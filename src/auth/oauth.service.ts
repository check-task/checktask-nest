import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, createPublicKey, randomBytes, verify, type JsonWebKey } from 'node:crypto';
import { Provider } from '../common/enums';
import { RedisService } from '../common/redis/redis.service';
import { BadRequestError, CustomError, InternalServerError, UnauthorizedError } from '../common/response/error/custom.error';
import { toKstString } from '../common/utils/date.util';
import type { User } from '../users/entities/user.entity';
import type { AppleCallbackDto, SocialAgreementDto } from './auth.dto';
import { AuthRepository, DuplicateAccountEmailError } from './auth.repository';
import { AccountLifecycleService } from './account-lifecycle.service';

export const KAKAO_FLOW_TTL = 600;
export const APPLE_FLOW_TTL = 600;
const APPLE_ISSUER = 'https://appleid.apple.com';
const STATE_PATTERN = /^(prod|local)\.[a-f0-9]{64}$/;

type AppleClaims = {
  sub: string;
  email?: unknown;
  email_verified?: unknown;
  nonce?: unknown;
};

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
export class OAuthService {
  constructor(
    private readonly authRepository: AuthRepository,
    private readonly redisService: RedisService,
    private readonly config: ConfigService,
    private readonly lifecycle: AccountLifecycleService,
  ) {}

  startApple(target: unknown) {
    if (target !== undefined && target !== 'prod' && target !== 'local') {
      throw this.invalidState();
    }
    this.appleFrontendUrl(target === 'local');
    const state = `${target ?? 'prod'}.${randomBytes(32).toString('hex')}`;
    const url = new URL('/auth/authorize', APPLE_ISSUER);
    url.search = new URLSearchParams({
      client_id: this.requiredConfig('APPLE_WEB_CLIENT_ID'),
      redirect_uri: this.requiredConfig('APPLE_REDIRECT_URI'),
      response_type: 'code id_token',
      response_mode: 'form_post',
      scope: 'name email',
      state,
      nonce: this.digest(state),
    }).toString();
    return { url: url.toString(), state };
  }

  async completeAppleCallback(
    body: AppleCallbackDto,
    cookie: string | null,
  ) {
    const { state, code, id_token: identityToken, user, error } = body;
    if (typeof state !== 'string' || !STATE_PATTERN.test(state) || state !== cookie) {
      throw this.invalidState();
    }
    if (error === 'user_cancelled_authorize') {
      const login = new URL('/login', this.appleFrontendUrl(state.startsWith('local.')));
      login.searchParams.set('error', 'APPLE_AUTH_CANCELLED');
      return { user: null, url: login.toString() };
    }
    if (error !== undefined) {
      throw this.appleAuthFailed();
    }
    if (typeof code !== 'string' || !code.trim() || code.length > 2048) {
      throw new BadRequestError('INVALID_APPLE_CALLBACK', 'Apple 인증 코드가 올바르지 않습니다.');
    }
    const url = this.appleFrontendUrl(state.startsWith('local.'));
    const nickname = this.appleNickname(user);
    const clientId = this.requiredConfig('APPLE_WEB_CLIENT_ID');
    const nonce = this.digest(state);
    const keys = await this.appleKeys();
    const claims = this.verifyAppleToken(identityToken, clientId, keys, nonce);
    const exchanged = await this.requestApple<{ id_token?: unknown; refresh_token?: unknown }>('/auth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: this.requiredConfig('APPLE_CLIENT_SECRET'),
        redirect_uri: this.requiredConfig('APPLE_REDIRECT_URI'),
        grant_type: 'authorization_code',
        code,
      }),
    });
    const confirmed = this.verifyAppleToken(exchanged?.id_token, clientId, keys);
    if (claims.sub !== confirmed.sub) throw this.invalidAppleToken();

    const result = await this.signinAppleAccount(claims, nickname);
    if (typeof exchanged.refresh_token === 'string') {
      await this.lifecycle.rememberAppleToken(result.user.id, 'web', clientId, exchanged.refresh_token);
    }
    url.searchParams.set('isNewUser', String(result.isNewUser));
    return { user: result.user, url: url.toString() };
  }

  async signinAppleApp(identityToken: unknown, user: unknown, authorizationCode?: unknown) {
    if (identityToken === undefined || identityToken === null || identityToken === '') {
      throw new BadRequestError('TOKEN_REQUIRED', 'Apple 토큰을 입력해주세요.');
    }
    if (typeof identityToken !== 'string') {
      throw new BadRequestError('INVALID_APPLE_REQUEST', 'Apple 토큰 형식이 올바르지 않습니다.');
    }
    const nickname = this.appleNickname(user);
    const clientId = this.requiredConfig('APPLE_APP_CLIENT_ID');
    const keys = await this.appleKeys();
    const claims = this.verifyAppleToken(identityToken, clientId, keys);
    let refreshToken: unknown;
    if (authorizationCode !== undefined) {
      if (typeof authorizationCode !== 'string' || !authorizationCode.trim() || authorizationCode.length > 2048) {
        throw new BadRequestError('INVALID_APPLE_REQUEST', 'Apple 인증 코드가 올바르지 않습니다.');
      }
      const exchanged = await this.requestApple<{ id_token?: unknown; refresh_token?: unknown }>('/auth/token', {
        method: 'POST',
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: this.requiredConfig('APPLE_APP_CLIENT_SECRET'),
          grant_type: 'authorization_code',
          code: authorizationCode,
        }),
      });
      if (this.verifyAppleToken(exchanged.id_token, clientId, keys).sub !== claims.sub) {
        throw this.invalidAppleToken();
      }
      refreshToken = exchanged.refresh_token;
    }
    const result = await this.signinAppleAccount(claims, nickname);
    if (typeof refreshToken === 'string') {
      await this.lifecycle.rememberAppleToken(result.user.id, 'app', clientId, refreshToken);
    }
    return result;
  }

  private async signinAppleAccount(claims: AppleClaims, nickname?: string) {
    const key = { provider: Provider.APPLE, providerId: claims.sub };
    let user = await this.authRepository.findProviderAccount(key);
    if (!user) {
      const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
      if (
        (claims.email_verified !== true && claims.email_verified !== 'true') ||
        !/^[^\s@]+@[^\s@]+$/.test(email) ||
        email.length > 50
      ) {
        throw this.invalidAppleToken();
      }
      try {
        user = await this.authRepository.createSocialAccount({
          ...key,
          email,
          nickname: nickname || Array.from(email.split('@')[0]).slice(0, 30).join(''),
          phoneNum: '',
          profileImage: null,
          password: null,
        });
      } catch (error) {
        if (error instanceof DuplicateAccountEmailError) {
          throw new CustomError(409, 'EMAIL_ALREADY_EXISTS', '이미 가입된 이메일입니다.');
        }
        throw error;
      }
    }
    return { user, isNewUser: await this.needsAgreement(user.id) };
  }

  private appleNickname(raw: unknown): string | undefined {
    if (raw === undefined) return;
    try {
      if (typeof raw !== 'string' || raw.length > 4096) throw new Error();
      const user = JSON.parse(raw) as { name?: { firstName?: unknown; lastName?: unknown } };
      if (!user || typeof user !== 'object' || Array.isArray(user)) throw new Error();
      const names = [user.name?.lastName, user.name?.firstName];
      if (names.some((name) => name != null && typeof name !== 'string')) throw new Error();
      const nickname = names.join('').replace(/[<>\p{Cc}]/gu, '').trim();
      return Array.from(nickname).slice(0, 30).join('');
    } catch {
      throw new BadRequestError('INVALID_APPLE_USER', 'Apple 사용자 정보 형식이 올바르지 않습니다.');
    }
  }

  private appleFrontendUrl(local: boolean): URL {
    const key = local ? 'APPLE_FRONTEND_LOCAL_URL' : 'APPLE_FRONTEND_URL';
    return new URL('/auth/apple/callback', this.requiredConfig(key));
  }

  private async appleKeys() {
    const result = await this.requestApple<{ keys: (JsonWebKey & { kid: string })[] }>('/auth/keys');
    if (!Array.isArray(result?.keys)) throw this.appleAuthFailed();
    return result.keys;
  }

  private async requestApple<T>(path: '/auth/token' | '/auth/keys', request?: RequestInit): Promise<T> {
    try {
      const response = await fetch(new URL(path, APPLE_ISSUER), {
        ...request,
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) return await response.json() as T;
      if (path === '/auth/token' && response.status === 400) {
        const body = await response.json() as { error?: string };
        if (body.error === 'invalid_grant') throw this.invalidAppleToken();
      }
    } catch (error) {
      if (error instanceof UnauthorizedError) throw error;
      throw this.appleAuthFailed();
    }
    throw this.appleAuthFailed();
  }

  private verifyAppleToken(
    token: unknown,
    audience: string,
    keys: Awaited<ReturnType<OAuthService['appleKeys']>>,
    nonce?: string,
  ): AppleClaims {
    if (typeof token !== 'string' || token.length > 8192 ||
        !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw this.invalidAppleToken();
    const [header, payload, signature] = token.split('.');
    let claims: AppleClaims & { aud?: unknown; iss?: unknown; exp?: unknown };
    try {
      const { alg, kid } = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
      const jwk = keys.find((key) => key?.kid === kid && key.kty === 'RSA');
      if (alg !== 'RS256' || typeof kid !== 'string' || !jwk ||
          !verify('RSA-SHA256', Buffer.from(`${header}.${payload}`),
            createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(signature, 'base64url'))) {
        throw this.invalidAppleToken();
      }
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      throw this.invalidAppleToken();
    }
    if (!claims || claims.iss !== APPLE_ISSUER || claims.aud !== audience ||
        typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 100 ||
        typeof claims.exp !== 'number' || !Number.isSafeInteger(claims.exp) ||
        (nonce !== undefined && claims.nonce !== nonce)) throw this.invalidAppleToken();
    if (claims.exp <= Date.now() / 1000) {
      throw new UnauthorizedError('APPLE_TOKEN_EXPIRED', 'Apple 토큰이 만료되었습니다.');
    }
    return claims;
  }

  private invalidAppleToken(): UnauthorizedError {
    return new UnauthorizedError('INVALID_APPLE_TOKEN', '유효하지 않은 Apple 토큰입니다.');
  }

  private appleAuthFailed(): InternalServerError {
    return new InternalServerError('APPLE_AUTH_FAILED', 'Apple 인증 중 오류가 발생했습니다.');
  }

  /**
   * 대상 프론트엔드를 나타내는 state와 카카오 인가 요청 URL을 생성한다.
   * @throws BadRequestError 지원하지 않는 프론트엔드 대상
   * @throws InternalServerError 카카오 연동 설정 누락
   */
  startKakao(target: unknown) {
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

  /**
   * 웹 콜백을 검증하고 카카오 계정 및 프론트엔드 이동 URL을 결정한다.
   * @throws BadRequestError state 불일치, 인가 코드 누락·재사용 또는 이메일 중복
   * @throws UnauthorizedError 카카오 인증 또는 사용자 정보 확인 실패
   */
  async completeKakaoCallback(
    code: unknown,
    state: unknown,
    cookie: string | null,
    error: unknown,
  ) {
    if (typeof state !== 'string' || !STATE_PATTERN.test(state)) {
      throw this.invalidState();
    }
    if (error !== undefined) {
      if (state !== cookie) throw this.invalidState();
      if (error !== 'access_denied') throw this.authFailed();
      const frontend = this.frontendUrl(state.startsWith('local.') ? 'local' : 'prod');
      const login = new URL('/login', frontend);
      login.searchParams.set('error', 'KAKAO_AUTH_CANCELLED');
      return { user: null, url: login.toString() };
    }
    if (typeof code !== 'string' || !code.trim() || code.length > 2048) {
      throw new BadRequestError(
        'INVALID_KAKAO_CALLBACK',
        '카카오 인증 코드가 존재하지 않습니다.',
      );
    }
    const callbackKey = `kakao_callback:${this.digest(code)}`;
    if (await this.redisService.get(callbackKey))
      throw this.duplicateCallback();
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
    if (
      !(await this.redisService.setIfNotExists(
        callbackKey,
        '1',
        KAKAO_FLOW_TTL,
      ))
    ) {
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
    const profile = await this.getKakaoProfile(token.access_token);
    const user = await this.findOrCreateUser(profile);

    const isNewUser = await this.needsAgreement(user.id);
    url.searchParams.set('isNewUser', String(isNewUser));
    return { url: url.toString(), user };
  }

  /**
   * 카카오 SDK 토큰의 앱 ID와 사용자 ID를 확인하고 서비스 계정을 조회하거나 생성한다.
   * @throws BadRequestError 토큰 누락·만료 또는 이메일 중복
   */
  async signinKakaoApp(accessToken: unknown) {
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
      const profile = await this.getKakaoProfile(accessToken);
      if (profile?.id !== info.id) throw this.invalidAppToken();
      user = await this.findOrCreateUser(profile);
    } catch (error) {
      if (error instanceof UnauthorizedError) throw this.invalidAppToken();
      throw error;
    }
    return { user, isNewUser: await this.needsAgreement(user.id) };
  }

  private getKakaoProfile(accessToken: string): Promise<KakaoProfile> {
    return this.requestKakao<KakaoProfile>(
      'https://kapi.kakao.com/v2/user/me',
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      },
    );
  }

  private async needsAgreement(userId: number): Promise<boolean> {
    return !(await this.authRepository.hasAgreement(userId));
  }

  private invalidAppToken(): BadRequestError {
    return new BadRequestError(
      'INVALID_KAKAO_TOKEN',
      '유효하지 않은 카카오 액세스 토큰입니다.',
    );
  }

  /**
   * 소셜 가입 계정의 최초 약관 동의를 기록한다.
   * @throws BadRequestError 필수 약관 미동의 또는 자체 가입 계정
   * @throws UnauthorizedError 계정을 찾을 수 없음
   */
  async agreeToSocialTerms(
    userId: number,
    dto: SocialAgreementDto,
  ): Promise<void> {
    if (!dto.isTermsAgreed) {
      throw new BadRequestError(
        'TERMS_REQUIRED',
        '필수 약관에 동의해야 합니다.',
      );
    }
    const date = toKstString(new Date()).slice(0, 10);
    const result = await this.authRepository.saveSocialAgreement(userId, {
      termsAgreedAt: date,
      isThirdParty: dto.isThirdParty ?? false,
      thirdPartyUpdatedAt: dto.isThirdParty ? date : null,
      isMarketing: dto.isMarketing ?? false,
      marketingUpdatedAt: dto.isMarketing ? date : null,
    });
    if (result === 'missing')
      throw new UnauthorizedError('UNAUTHORIZED', '인증 정보가 없습니다.');
    if (result === 'local')
      throw new BadRequestError(
        'NOT_SOCIAL_USER',
        '소셜 가입 계정만 이용할 수 있습니다.',
      );
  }

  /**
   * 카카오 회원번호로 계정을 조회하고, 최초 로그인 시 검증된 이메일로 계정을 생성한다.
   * @throws BadRequestError 다른 계정에서 이미 사용 중인 이메일
   * @throws UnauthorizedError 카카오 회원번호 또는 이메일 검증 실패
   */
  private async findOrCreateUser(profile: KakaoProfile): Promise<User> {
    if (!Number.isSafeInteger(profile?.id) || (profile.id ?? 0) <= 0) {
      throw this.authFailed();
    }
    const where = { provider: Provider.KAKAO, providerId: String(profile.id) };
    const existing = await this.authRepository.findProviderAccount(where);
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
    const nickname = account.profile?.nickname?.trim() || '카카오 사용자';
    const image = account.profile?.profile_image_url;
    try {
      return await this.authRepository.createSocialAccount({
        ...where,
        email,
        nickname: Array.from(nickname).slice(0, 30).join(''),
        phoneNum: '',
        profileImage:
          image?.startsWith('https://') && image.length <= 200 ? image : null,
      });
    } catch (error) {
      if (error instanceof DuplicateAccountEmailError)
        throw this.duplicateEmail();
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
