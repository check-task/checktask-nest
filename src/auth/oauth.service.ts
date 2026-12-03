import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes } from 'node:crypto';
import { DataSource, QueryFailedError } from 'typeorm';
import { Provider } from '../common/enums';
import { RedisService } from '../common/redis/redis.service';
import {
  BadRequestError,
  InternalServerError,
  UnauthorizedError,
} from '../common/response/error/custom.error';
import { toKstString } from '../common/utils/date.util';
import { DEFAULT_FOLDER_TITLE, Folder } from '../folders/folder.entity';
import { UserAgreement } from '../users/entities/user-agreement.entity';
import { UserAlarmSetting } from '../users/entities/user-alarm-setting.entity';
import { User } from '../users/entities/user.entity';
import type { SocialAgreementDto } from './oauth.dto';

export const KAKAO_FLOW_TTL = 600;
const STATE_PATTERN = /^(prod|local)\.[a-f0-9]{64}$/;

interface KakaoProfile {
  id?: number;
  kakao_account?: {
    email?: string;
    is_email_valid?: boolean;
    is_email_verified?: boolean;
    profile?: { nickname?: string; profile_image_url?: string };
  };
}

@Injectable()
export class KakaoService {
  constructor(
    private readonly config: ConfigService,
    private readonly redis: RedisService,
    private readonly dataSource: DataSource,
  ) {}

  start(target: unknown) {
    if (target !== undefined && target !== 'prod' && target !== 'local') {
      throw this.invalidState();
    }
    const frontend = target ?? 'prod';
    this.frontendUrl(frontend);
    const state = `${frontend}.${randomBytes(32).toString('hex')}`;
    const url = new URL('https://kauth.kakao.com/oauth/authorize');
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: this.requiredConfig('KAKAO_CLIENT_ID'),
      redirect_uri: this.requiredConfig('KAKAO_REDIRECT_URI'),
      state,
    }).toString();
    return { url: url.toString(), state };
  }

  async callback(
    code: unknown,
    state: unknown,
    cookie: string | null,
    error: unknown,
  ) {
    if (typeof state !== 'string' || !STATE_PATTERN.test(state)) {
      throw this.invalidState();
    }
    if (error !== undefined && state === cookie) throw this.authFailed();
    if (typeof code !== 'string' || !code.trim() || code.length > 2048) {
      throw new BadRequestError(
        'INVALID_KAKAO_CALLBACK',
        '카카오 인증 코드가 존재하지 않습니다.',
      );
    }
    const callbackKey = `kakao_callback:${this.digest(code)}`;
    if (await this.redis.get(callbackKey)) throw this.duplicateCallback();
    if (state !== cookie) throw this.invalidState();

    const url = this.frontendUrl(state.startsWith('local.') ? 'local' : 'prod');
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: this.requiredConfig('KAKAO_CLIENT_ID'),
      redirect_uri: this.requiredConfig('KAKAO_REDIRECT_URI'),
      code,
    });
    const secret = this.config.get<string>('KAKAO_CLIENT_SECRET');
    if (secret) params.set('client_secret', secret);
    if (!(await this.redis.setIfNotExists(callbackKey, '1', KAKAO_FLOW_TTL))) {
      throw this.duplicateCallback();
    }

    const token = await this.requestKakao<{ access_token?: string }>(
      'https://kauth.kakao.com/oauth/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params,
      },
    );
    if (typeof token?.access_token !== 'string' || !token.access_token) {
      throw this.authFailed();
    }
    const profile = await this.requestKakao<KakaoProfile>(
      'https://kapi.kakao.com/v2/user/me',
      {
        headers: { Authorization: `Bearer ${token.access_token}` },
      },
    );
    const user = await this.findOrCreateUser(profile);

    if (user.deletedAt) {
      const restoreToken = randomBytes(32).toString('hex');
      await this.redis.set(
        `kakao_restore_token:${this.digest(restoreToken)}`,
        JSON.stringify({
          userId: user.id,
          deletedAt: user.deletedAt.toISOString(),
        }),
        KAKAO_FLOW_TTL,
      );
      const login = new URL('/login', url);
      login.searchParams.set('status', 'withdrawn');
      login.searchParams.set('token', restoreToken);
      return { url: login.toString(), user: null };
    }
    const agreed = await this.dataSource
      .getRepository(UserAgreement)
      .existsBy({ userId: user.id });
    url.searchParams.set('isNewUser', String(!agreed));
    return { url: url.toString(), user };
  }

  async signinApp(accessToken: unknown) {
    if (accessToken == null || accessToken === '') {
      throw new BadRequestError(
        'TOKEN_REQUIRED',
        '카카오 액세스 토큰이 필요합니다.',
      );
    }
    if (
      typeof accessToken !== 'string' ||
      !/^[!-~]{1,4096}$/.test(accessToken)
    ) {
      throw this.invalidAppToken();
    }
    const appId = this.requiredConfig('KAKAO_APP_ID');
    if (!/^[1-9]\d*$/.test(appId)) throw new InternalServerError();
    const request = { headers: { Authorization: `Bearer ${accessToken}` } };
    let user: User;
    try {
      const info = await this.requestKakao<{
        id: number;
        app_id: number;
        expires_in: number;
      }>('https://kapi.kakao.com/v1/user/access_token_info', request);
      if (String(info?.app_id) !== appId || !(info.expires_in > 0)) {
        throw this.invalidAppToken();
      }
      const profile = await this.requestKakao<KakaoProfile>(
        'https://kapi.kakao.com/v2/user/me',
        request,
      );
      if (profile?.id !== info.id) throw this.invalidAppToken();
      user = await this.findOrCreateUser(profile);
    } catch (error) {
      if (error instanceof UnauthorizedError) throw this.invalidAppToken();
      throw error;
    }
    if (user.deletedAt) {
      throw new BadRequestError(
        'ALREADY_WITHDRAWN',
        '이미 탈퇴 처리된 사용자입니다.',
      );
    }
    const agreed = await this.dataSource
      .getRepository(UserAgreement)
      .existsBy({ userId: user.id });
    return { user, isNewUser: !agreed };
  }

  private invalidAppToken(): BadRequestError {
    return new BadRequestError(
      'INVALID_KAKAO_TOKEN',
      '유효하지 않은 카카오 액세스 토큰입니다.',
    );
  }

  async agree(userId: number, dto: SocialAgreementDto): Promise<void> {
    if (!dto.isTermsAgreed) {
      throw new BadRequestError(
        'TERMS_REQUIRED',
        '필수 약관에 동의해야 합니다.',
      );
    }
    await this.dataSource.transaction(async (manager) => {
      const user = await manager.findOne(User, {
        where: { id: userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!user)
        throw new UnauthorizedError('UNAUTHORIZED', '인증 정보가 없습니다.');
      if (!user.provider) {
        throw new BadRequestError(
          'NOT_SOCIAL_USER',
          '소셜 가입 계정만 이용할 수 있습니다.',
        );
      }
      const date = toKstString(new Date()).slice(0, 10);
      await manager
        .createQueryBuilder()
        .insert()
        .into(UserAgreement)
        .values({
          userId,
          termsAgreedAt: date,
          isThirdParty: dto.isThirdParty ?? false,
          thirdPartyUpdatedAt: dto.isThirdParty ? date : null,
          isMarketing: dto.isMarketing ?? false,
          marketingUpdatedAt: dto.isMarketing ? date : null,
        })
        .orIgnore()
        .execute();
    });
  }

  private async findOrCreateUser(profile: KakaoProfile): Promise<User> {
    if (!Number.isSafeInteger(profile?.id) || (profile.id ?? 0) <= 0) {
      throw this.authFailed();
    }
    const where = { provider: Provider.KAKAO, providerId: String(profile.id) };
    const users = this.dataSource.getRepository(User);
    const existing = await users.findOne({ where, withDeleted: true });
    if (existing) return existing;

    const account = profile.kakao_account;
    const email =
      typeof account?.email === 'string'
        ? account.email.trim().toLowerCase()
        : '';
    if (
      !email ||
      email.length > 50 ||
      !account?.is_email_valid ||
      !account.is_email_verified
    ) {
      throw this.authFailed();
    }
    const duplicate = await users
      .createQueryBuilder('user')
      .withDeleted()
      .where('LOWER(user.email) = :email', { email })
      .getOne();
    if (duplicate) {
      if (
        duplicate.provider === where.provider &&
        duplicate.providerId === where.providerId
      ) {
        return duplicate;
      }
      throw this.duplicateEmail();
    }

    const nickname = account.profile?.nickname?.trim() || '카카오 사용자';
    const image = account.profile?.profile_image_url;
    try {
      return await this.dataSource.transaction(async (manager) => {
        const user = await manager.save(User, {
          ...where,
          email,
          nickname: Array.from(nickname).slice(0, 30).join(''),
          phoneNum: '',
          profileImage:
            image?.startsWith('https://') && image.length <= 200 ? image : null,
        });
        await manager.insert(Folder, {
          userId: user.id,
          folderTitle: DEFAULT_FOLDER_TITLE,
          color: '#818892',
        });
        await manager.insert(UserAlarmSetting, { userId: user.id });
        return user;
      });
    } catch (error) {
      if (!(error instanceof QueryFailedError)) throw error;
      const driver = error.driverError as {
        code?: string;
        constraint?: string;
      };
      if (driver.code !== '23505') throw error;
      const concurrent = await users.findOne({ where, withDeleted: true });
      if (concurrent) return concurrent;
      if (driver.constraint === 'User_email_key') throw this.duplicateEmail();
      throw error;
    }
  }

  private async requestKakao<T>(url: string, request: RequestInit): Promise<T> {
    try {
      const response = await fetch(url, {
        ...request,
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      if (response.status >= 500 || response.status === 429)
        throw new InternalServerError();
      if (!response.ok) throw this.authFailed();
      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof UnauthorizedError) throw error;
      throw new InternalServerError();
    }
  }

  private frontendUrl(target: 'prod' | 'local'): URL {
    const key =
      target === 'local' ? 'KAKAO_FRONTEND_LOCAL_URL' : 'KAKAO_FRONTEND_URL';
    return new URL(this.requiredConfig(key));
  }

  private requiredConfig(key: string): string {
    const value = this.config.get<string>(key);
    if (!value) throw new InternalServerError();
    return value;
  }

  private digest(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }

  private invalidState(): BadRequestError {
    return new BadRequestError(
      'INVALID_STATE',
      '잘못된 state값을 입력했습니다.',
    );
  }

  private duplicateCallback(): BadRequestError {
    return new BadRequestError(
      'DUPLICATED_CALLBACK',
      '이미 처리된 카카오 콜백입니다.',
    );
  }

  private duplicateEmail(): BadRequestError {
    return new BadRequestError(
      'EMAIL_ALREADY_EXISTS',
      '이미 가입된 이메일입니다.',
    );
  }

  private authFailed(): UnauthorizedError {
    return new UnauthorizedError(
      'KAKAO_AUTH_FAILED',
      '카카오 인증에 실패하였습니다.',
    );
  }
}
