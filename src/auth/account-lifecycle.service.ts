import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { createHash, randomBytes } from 'node:crypto';
import { DataSource, In, IsNull, LessThan, type EntityManager } from 'typeorm';
import { UserAlarm } from '../alarms/alarm.entity';
import { Comment } from '../comments/comment.entity';
import type { AuthChannel } from '../common/auth/strategies/jwt.strategy';
import { AuthTokenService } from '../common/auth/auth-token.service';
import { Provider } from '../common/enums';
import { RedisService } from '../common/redis/redis.service';
import {
  BadRequestError,
  UnauthorizedError,
} from '../common/response/error/custom.error';
import { S3Service } from '../common/s3/s3.service';
import { Folder } from '../folders/folder.entity';
import { Member } from '../tasks/entities/member.entity';
import { TaskPriority } from '../tasks/entities/task-priority.entity';
import { TaskService } from '../tasks/task.service';
import { User } from '../users/entities/user.entity';

const DAY_MS = 86_400_000;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const RESTORE_TTL = 300;
const APPLE_REVOKED = 'revoked';
const APPLE_CHANNELS = [
  { channel: 'web', secretKey: 'APPLE_CLIENT_SECRET' },
  { channel: 'app', secretKey: 'APPLE_APP_CLIENT_SECRET' },
] as const;

interface AppleRevocationCredential {
  clientId: string;
  refreshToken: string;
}

function startOfKoreanDay(timestamp: number): number {
  return (
    Math.floor((timestamp + KST_OFFSET_MS) / DAY_MS) * DAY_MS - KST_OFFSET_MS
  );
}

interface RestoreGrant {
  userId: number;
  deletedAt: string;
  passwordVersion: number;
  channel: AuthChannel;
}

@Injectable()
export class AccountLifecycleService {
  private readonly logger = new Logger(AccountLifecycleService.name);
  private readonly retentionMs: number;

  constructor(
    private readonly source: DataSource,
    private readonly redis: RedisService,
    private readonly tokens: AuthTokenService,
    private readonly config: ConfigService,
    private readonly tasks: TaskService,
    private readonly s3: S3Service,
  ) {
    const days = Number(config.get('DELETE_AFTER_DAYS') ?? 7);
    if (!Number.isSafeInteger(days) || days < 1 || days > 36500) {
      throw new Error(
        'DELETE_AFTER_DAYS must be a positive integer up to 36500',
      );
    }
    this.retentionMs = days * DAY_MS;
  }

  async withdraw(id: number, passwordVersion: number): Promise<string> {
    const provider = await this.source.transaction(async (manager) => {
      const provider = await this.markWithdrawn(manager, id, passwordVersion);
      if (provider === Provider.APPLE) {
        const states = await this.readAppleRevocationStates(id);
        if (
          !states.some(
            ({ credential }) => credential && credential !== APPLE_REVOKED,
          )
        ) {
          throw new BadRequestError(
            'APPLE_REAUTH_REQUIRED',
            '탈퇴하려면 Apple로 다시 인증한 뒤 재시도해 주세요.',
          );
        }
      }
      await this.tasks.removeUserFromTasks(manager, id);
      return provider;
    });
    if (provider === Provider.KAKAO)
      return '카카오 회원 탈퇴가 완료되었습니다.';
    if (provider === Provider.APPLE) return '애플 회원 탈퇴가 완료되었습니다.';
    return '회원 탈퇴가 완료되었습니다.';
  }

  private async markWithdrawn(
    manager: EntityManager,
    id: number,
    passwordVersion: number,
  ): Promise<Provider | null> {
    const users = manager.getRepository(User);
    const user = await users.findOne({ where: { id }, withDeleted: true });
    if (!user)
      throw new UnauthorizedError('UNAUTHORIZED', '인증 정보가 없습니다.');
    if (
      user.provider !== null &&
      user.provider !== Provider.KAKAO &&
      user.provider !== Provider.APPLE
    ) {
      throw new BadRequestError(
        'UNSUPPORTED_PROVIDER',
        '지원하지 않는 로그인 방식입니다.',
      );
    }
    const result = await users.update(
      { id, passwordVersion, deletedAt: IsNull() },
      { deletedAt: new Date(), passwordVersion: () => 'password_version + 1' },
    );
    if (result.affected !== 1) {
      const current = await users.findOne({ where: { id }, withDeleted: true });
      if (
        current?.deletedAt &&
        current.passwordVersion === passwordVersion + 1
      ) {
        throw new BadRequestError(
          'ALREADY_WITHDRAWN',
          '이미 탈퇴 처리된 사용자입니다.',
        );
      }
      throw new UnauthorizedError('UNAUTHORIZED', '유효하지 않은 토큰입니다.');
    }
    return user.provider;
  }

  async issueRestoreToken(
    user: Pick<User, 'id' | 'deletedAt' | 'passwordVersion'>,
    channel: AuthChannel,
  ): Promise<string> {
    const remainingMs = user.deletedAt
      ? this.restoreDeadline(user.deletedAt) - Date.now()
      : 0;
    if (remainingMs <= 0 || !user.deletedAt) {
      throw new BadRequestError('USER_NOT_FOUND', '복구할 사용자가 없습니다.');
    }
    const token = randomBytes(32).toString('hex');
    const grant: RestoreGrant = {
      userId: user.id,
      deletedAt: user.deletedAt.toISOString(),
      passwordVersion: user.passwordVersion,
      channel,
    };
    await this.redis.set(
      this.restoreKey(token),
      JSON.stringify(grant),
      Math.min(RESTORE_TTL, Math.ceil(remainingMs / 1000)),
    );
    return token;
  }

  async restore(token: unknown) {
    if (token == null || token === '') {
      throw new BadRequestError('TOKEN_REQUIRED', '복구 토큰이 필요합니다.');
    }
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) {
      throw this.invalidToken();
    }
    const key = this.restoreKey(token);
    const raw = await this.redis.get(key);
    if (!raw) throw this.invalidToken();
    const grant = JSON.parse(raw) as RestoreGrant;

    const result = await this.source.transaction(async (manager) => {
      const user = await manager.findOne(User, {
        where: { id: grant.userId },
        withDeleted: true,
        lock: { mode: 'pessimistic_write' },
      });
      if (!user)
        throw new BadRequestError(
          'USER_NOT_FOUND',
          '복구할 사용자가 없습니다.',
        );
      if (
        user.deletedAt?.toISOString() !== grant.deletedAt ||
        user.passwordVersion !== grant.passwordVersion ||
        this.restoreDeadline(user.deletedAt) <= Date.now() ||
        (await this.redis.get(key)) !== raw
      ) {
        throw this.invalidToken();
      }
      await manager.update(User, user.id, { deletedAt: null });
      const tokens = await (grant.channel === 'web'
        ? this.tokens.issueWeb(user.id, user.passwordVersion)
        : this.tokens.issueApp(user.id, user.passwordVersion));
      return { channel: grant.channel, tokens };
    });
    try {
      await this.redis.del(key);
    } catch {
      this.logger.warn('사용한 복구 토큰의 Redis 키를 삭제하지 못했습니다.');
    }
    return result;
  }

  async rememberAppleToken(
    id: number,
    channel: AuthChannel,
    clientId: string,
    refreshToken: string,
  ) {
    if (!refreshToken) return;
    await this.source.transaction(async (manager) => {
      // 영구 삭제와 같은 사용자 행을 잠근 상태에서만 토큰을 저장한다.
      const user = await manager.findOne(User, {
        select: { id: true },
        where: { id, provider: Provider.APPLE },
        withDeleted: true,
        lock: { mode: 'pessimistic_read' },
      });
      if (!user) return;
      await this.redis.set(
        this.appleKey(id, channel),
        JSON.stringify({ clientId, refreshToken }),
      );
    });
  }

  private restoreDeadline(deletedAt: Date): number {
    return startOfKoreanDay(deletedAt.getTime()) + this.retentionMs;
  }

  @Cron('0 0 0 * * *', { timeZone: 'Asia/Seoul', waitForCompletion: true })
  async purgeExpiredAccounts() {
    const cutoff = new Date(
      startOfKoreanDay(Date.now()) - this.retentionMs + DAY_MS,
    );
    const expired = LessThan(cutoff);
    const users = await this.source.getRepository(User).find({
      select: { id: true },
      where: { deletedAt: expired },
      withDeleted: true,
    });
    for (const { id } of users) {
      try {
        const provider = await this.source.transaction(async (manager) => {
          const user = await manager.findOne(User, {
            where: { id, deletedAt: expired },
            withDeleted: true,
            lock: { mode: 'pessimistic_write' },
          });
          if (!user) return;
          await manager.delete(Comment, { userId: id });
          await manager.delete(UserAlarm, { userId: id });
          await manager.delete(TaskPriority, { userId: id });
          await manager.delete(Member, { userId: id });
          const folders = await manager.find(Folder, {
            select: { id: true },
            where: { userId: id },
          });
          if (folders.length) {
            await manager.update(
              Member,
              { folderId: In(folders.map(({ id }) => id)) },
              { folderId: null },
            );
          }
          await manager.delete(Folder, { userId: id });
          // 실패하면 탈퇴 상태를 유지하고 다음 배치에서 다시 정리한다.
          await this.s3.deleteProfileImage(user.profileImage);
          await this.disconnectProvider(user);
          await manager.delete(User, id);
          return user.provider;
        });
        if (provider === Provider.APPLE) {
          await Promise.all(
            APPLE_CHANNELS.map(({ channel }) =>
              this.redis.del(this.appleKey(id, channel)),
            ),
          );
        }
      } catch (error) {
        this.logger.error(`탈퇴 계정 정리 실패 (userId=${id})`, error);
      }
    }
  }

  private async disconnectProvider({ id, provider, providerId }: User) {
    if (provider === Provider.KAKAO && providerId) {
      const adminKey = this.config.getOrThrow<string>('KAKAO_ADMIN_KEY');
      const response = await this.postProvider(
        'https://kapi.kakao.com/v1/user/unlink',
        {
          target_id_type: 'user_id',
          target_id: providerId,
        },
        { Authorization: `KakaoAK ${adminKey}` },
      );
      if (response.ok) return;
      if (response.status === 400) {
        const body = (await response.json().catch(() => null)) as {
          code?: number;
        } | null;
        if (body?.code === -101) return;
      }
      throw new Error(`카카오 연결 해제 실패 (HTTP ${response.status})`);
    }
    if (provider === Provider.APPLE) {
      const states = await this.readAppleRevocationStates(id);
      if (!states.some(({ credential }) => credential)) {
        throw new Error('Apple 철회 자격 증명이 없습니다.');
      }
      for (const { channel, secretKey, credential } of states) {
        if (credential && credential !== APPLE_REVOKED) {
          await this.revokeAppleToken(id, channel, secretKey, credential);
        }
      }
    }
  }

  private readAppleRevocationStates(id: number) {
    return Promise.all(
      APPLE_CHANNELS.map(async ({ channel, secretKey }) => {
        const raw = await this.redis.get(this.appleKey(id, channel));
        const credential =
          raw === APPLE_REVOKED
            ? APPLE_REVOKED
            : raw
              ? (JSON.parse(raw) as AppleRevocationCredential)
              : null;
        return { channel, secretKey, credential } as const;
      }),
    );
  }

  private async revokeAppleToken(
    id: number,
    channel: AuthChannel,
    secretKey: string,
    { clientId, refreshToken }: AppleRevocationCredential,
  ) {
    const response = await this.postProvider(
      'https://appleid.apple.com/auth/revoke',
      {
        client_id: clientId,
        client_secret: this.config.getOrThrow<string>(secretKey),
        token: refreshToken,
        token_type_hint: 'refresh_token',
      },
    );
    if (!response.ok) {
      throw new Error(
        `애플 연결 해제 실패 (channel=${channel}, HTTP ${response.status})`,
      );
    }
    // DB 삭제가 실패해도 다음 배치에서 철회 완료를 확인할 수 있다.
    await this.redis.set(this.appleKey(id, channel), APPLE_REVOKED);
  }

  private async postProvider(
    url: string,
    fields: Record<string, string>,
    headers?: Record<string, string>,
  ) {
    return fetch(url, {
      method: 'POST',
      headers,
      body: new URLSearchParams(fields),
      signal: AbortSignal.timeout(5000),
    });
  }

  private invalidToken() {
    return new BadRequestError(
      'INVALID_TOKEN',
      '유효하지 않거나 만료된 토큰입니다.',
    );
  }

  private restoreKey(token: string) {
    return `restore_token:${createHash('sha256').update(token).digest('hex')}`;
  }

  private appleKey(id: number, channel: AuthChannel) {
    return `apple_refresh_token:${channel}:${id}`;
  }
}
