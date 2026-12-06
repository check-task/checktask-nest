import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService, type JwtSignOptions } from '@nestjs/jwt';
import { createHmac, randomUUID } from 'node:crypto';
import type { AccessTokenPayload, AuthChannel } from './strategies/jwt.strategy';
import { RedisService } from '../redis/redis.service';
import { UnauthorizedError } from '../response/error/custom.error';

export const AUTH_SESSION_ACCOUNT_LOOKUP = Symbol('AUTH_SESSION_ACCOUNT_LOOKUP');

export interface AuthSessionAccountLookup {
  hasActivePasswordVersion(userId: number, passwordVersion: number): Promise<boolean>;
}

// 검증을 마친 토큰이 현재 토큰과 다르면 해당 세션의 갱신 권한을 폐기한다.
const ROTATE_REFRESH_TOKEN = `
local current = redis.call('GET', KEYS[1])
if not current then return 0 end
if current ~= ARGV[1] then
  redis.call('DEL', KEYS[1])
  return 0
end
redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL')
return 1
`;

interface RefreshPayload {
  userId: number;
  channel: AuthChannel;
  sessionId: string;
  jti: string;
  exp: number;
  passwordVersion?: number;
}

@Injectable()
export class AuthTokenService {
  private readonly accessExpiry: JwtSignOptions['expiresIn'];
  private readonly refreshExpiry: JwtSignOptions['expiresIn'];
  private readonly refreshSecret: Buffer;

  constructor(
    private readonly jwt: JwtService,
    private readonly redis: RedisService,
    @Inject(AUTH_SESSION_ACCOUNT_LOOKUP)
    private readonly accountLookup: AuthSessionAccountLookup,
    config: ConfigService,
  ) {
    this.accessExpiry =
      config.get<JwtSignOptions['expiresIn']>('JWT_ACCESS_EXPIRES_IN') || '1h';
    this.refreshExpiry =
      config.get<JwtSignOptions['expiresIn']>('JWT_REFRESH_EXPIRES_IN') || '7d';
    const secret =
      config.get<string>('JWT_REFRESH_SECRET') ||
      config.getOrThrow<string>('JWT_SECRET');
    this.refreshSecret = createHmac('sha256', secret)
      .update('checktask:refresh-token:v1')
      .digest();
  }

  /** 브라우저 쿠키 인증용 토큰과 갱신 세션을 발급한다. */
  issueWeb(userId: number, passwordVersion: number) {
    return this.issue(userId, 'web', passwordVersion);
  }

  /** 모바일 Bearer 인증용 토큰과 갱신 세션을 발급한다. */
  issueApp(userId: number, passwordVersion: number) {
    return this.issue(userId, 'app', passwordVersion);
  }

  private async issue(
    userId: number,
    channel: AuthChannel,
    passwordVersion: number,
  ) {
    const sessionId = randomUUID();
    const jti = randomUUID();
    const [accessToken, refreshToken] = await Promise.all([
      this.signAccess(userId, channel, passwordVersion),
      this.jwt.signAsync(
        { userId, channel, sessionId, jti, passwordVersion },
        { secret: this.refreshSecret, expiresIn: this.refreshExpiry },
      ),
    ]);
    const { exp } = this.jwt.decode<RefreshPayload>(refreshToken);
    const accessTimes = this.jwt.decode<{ iat: number; exp: number }>(
      accessToken,
    );
    const ttl = exp - Math.floor(Date.now() / 1000);
    if (ttl <= 0)
      throw new Error('Refresh Token 만료 시간은 0초보다 커야 합니다.');
    await this.redis.set(this.sessionKey(sessionId), jti, ttl);
    return {
      accessToken,
      accessTokenExpireIn: accessTimes.exp - accessTimes.iat,
      refreshToken,
      refreshExpiresAt: new Date(exp * 1000),
    };
  }

  /**
   * 웹 세션의 토큰을 교체한다.
   * @throws UnauthorizedError 세션이 만료됐거나 갱신 토큰이 유효하지 않음
   */
  rotateWeb(token: string | null) {
    return this.rotate(token, 'web');
  }

  /**
   * 앱 세션의 토큰을 교체한다.
   * @throws UnauthorizedError 세션이 만료됐거나 갱신 토큰이 유효하지 않음
   */
  rotateApp(token: string | null) {
    return this.rotate(token, 'app');
  }

  /** 토큰의 발급 경로가 일치할 때 해당 갱신 세션을 폐기한다. */
  async revokeRefreshSession(token: string | null, channel: AuthChannel) {
    const payload = await this.verifyRefresh(token);
    if (payload?.channel === channel) {
      await this.redis.del(this.sessionKey(payload.sessionId));
    }
  }

  private async rotate(token: string | null, channel: AuthChannel) {
    const payload = await this.verifyRefresh(token);
    if (payload?.channel !== channel) throw this.invalidRefresh();
    // 기존 토큰은 최초 비밀번호 버전에 속한다.
    const { userId, sessionId, jti, exp, passwordVersion = 0 } = payload;
    const sessionKey = this.sessionKey(sessionId);
    const userExists = await this.accountLookup.hasActivePasswordVersion(
      userId,
      passwordVersion,
    );
    if (!userExists) {
      await this.redis.del(sessionKey);
      throw this.invalidRefresh();
    }

    const nextJti = randomUUID();
    const [accessToken, refreshToken] = await Promise.all([
      this.signAccess(userId, channel, passwordVersion),
      this.jwt.signAsync(
        { userId, channel, sessionId, jti: nextJti, exp, passwordVersion },
        { secret: this.refreshSecret },
      ),
    ]);
    const rotated = await this.redis.eval(
      ROTATE_REFRESH_TOKEN,
      [sessionKey],
      [jti, nextJti],
    );
    if (rotated !== 1) throw this.invalidRefresh();

    const accessTimes = this.jwt.decode<{ iat: number; exp: number }>(
      accessToken,
    );
    return {
      accessToken,
      accessTokenExpireIn: accessTimes.exp - accessTimes.iat,
      refreshToken,
      refreshExpiresAt: new Date(exp * 1000),
    };
  }

  private signAccess(id: number, channel: AuthChannel, passwordVersion: number) {
    const payload: AccessTokenPayload = {
      id,
      channel,
      passwordVersion,
      provider: null,
      providerId: null,
    };
    return this.jwt.signAsync(payload, { expiresIn: this.accessExpiry });
  }

  private async verifyRefresh(
    token: string | null,
  ): Promise<RefreshPayload | null> {
    if (!token) return null;
    try {
      return await this.jwt.verifyAsync<RefreshPayload>(token, {
        secret: this.refreshSecret,
        algorithms: ['HS256'],
      });
    } catch {
      return null;
    }
  }

  private sessionKey(sessionId: string): string {
    return `refresh_session:${sessionId}`;
  }

  private invalidRefresh() {
    return new UnauthorizedError(
      'INVALID_REFRESH_TOKEN',
      '세션이 만료되었습니다. 다시 로그인해 주세요.',
    );
  }
}
