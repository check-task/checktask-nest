import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { Repository } from 'typeorm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthTokenService } from '../../../src/auth/auth-token.service';
import type { RedisService } from '../../../src/common/redis/redis.service';
import { User } from '../../../src/users/entities/user.entity';

describe('AuthTokenService', () => {
  const jwt = new JwtService({ secret: 'access-test-key' });
  const config = new ConfigService({
    JWT_SECRET: 'access-test-key',
    JWT_REFRESH_SECRET: 'refresh-test-key',
  });
  const sessions = new Map<string, string>();
  const redis = {
    set: vi.fn(async (key: string, value: string) => {
      sessions.set(key, value);
    }),
    del: vi.fn(async (key: string) => {
      sessions.delete(key);
    }),
    eval: vi.fn(
      async (_script: string, [key]: string[], [current, next]: string[]) => {
        if (sessions.get(key) !== current) {
          sessions.delete(key);
          return 0;
        }
        sessions.set(key, next);
        return 1;
      },
    ),
  };
  const users = { existsBy: vi.fn().mockResolvedValue(true) };
  const service = new AuthTokenService(
    jwt,
    redis as unknown as RedisService,
    users as unknown as Repository<User>,
    config,
  );

  beforeEach(() => {
    sessions.clear();
    vi.clearAllMocks();
  });

  it('갱신 시 토큰을 교체하되 세션 만료 시각은 유지한다', async () => {
    const initial = await service.issue(42);
    const next = await service.rotate(initial.refreshToken);

    expect(next.refreshToken).not.toBe(initial.refreshToken);
    expect(next.refreshExpiresAt).toEqual(initial.refreshExpiresAt);
    expect(await jwt.verifyAsync(next.accessToken)).toMatchObject({ id: 42 });
    await expect(jwt.verifyAsync(next.refreshToken)).rejects.toThrow();
  });

  it('동시 갱신은 한 번만 성공하며 재사용이 감지되면 후속 토큰도 폐기한다', async () => {
    const initial = await service.issue(42);
    const results = await Promise.allSettled([
      service.rotate(initial.refreshToken),
      service.rotate(initial.refreshToken),
    ]);
    const successful = results.filter(
      (result) => result.status === 'fulfilled',
    );
    expect(successful).toHaveLength(1);
    await expect(
      service.rotate(successful[0].value.refreshToken),
    ).rejects.toMatchObject({
      errorCode: 'INVALID_REFRESH_TOKEN',
    });
  });

  it('Access Token으로 재발급을 요청해도 세션 상태를 변경하지 않는다', async () => {
    const initial = await service.issue(42);

    await expect(service.rotate(initial.accessToken)).rejects.toMatchObject({
      errorCode: 'INVALID_REFRESH_TOKEN',
    });
    expect(redis.eval).not.toHaveBeenCalled();
    await expect(service.rotate(initial.refreshToken)).resolves.toBeDefined();
  });
});
