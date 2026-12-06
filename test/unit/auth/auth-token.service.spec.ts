import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { DataSource, Repository } from 'typeorm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthTokenService } from '../../../src/common/auth/auth-token.service';
import { AuthRepository } from '../../../src/auth/auth.repository';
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
  const users = {
    existsBy: vi.fn<Repository<User>['existsBy']>().mockResolvedValue(true),
  };
  const service = new AuthTokenService(
    jwt,
    redis as unknown as RedisService,
    new AuthRepository(users as unknown as Repository<User>, {} as DataSource),
    config,
  );

  beforeEach(() => {
    sessions.clear();
    vi.clearAllMocks();
    users.existsBy.mockResolvedValue(true);
  });

  it('갱신 시 토큰을 교체하되 세션 만료 시각은 유지한다', async () => {
    const initial = await service.issueWeb(42, 0);
    expect(initial.accessTokenExpireIn).toBe(3600);
    const next = await service.rotateWeb(initial.refreshToken);

    expect(users.existsBy).toHaveBeenCalledWith({ id: 42, passwordVersion: 0 });
    expect(next.refreshToken).not.toBe(initial.refreshToken);
    expect(next.refreshExpiresAt).toEqual(initial.refreshExpiresAt);
    expect(await jwt.verifyAsync(next.accessToken)).toMatchObject({
      id: 42,
      channel: 'web',
    });
    await expect(jwt.verifyAsync(next.refreshToken)).rejects.toThrow();
  });

  it('동시 갱신은 한 번만 성공하며 재사용이 감지되면 후속 토큰도 폐기한다', async () => {
    const initial = await service.issueWeb(42, 0);
    const results = await Promise.allSettled([
      service.rotateWeb(initial.refreshToken),
      service.rotateWeb(initial.refreshToken),
    ]);
    const successful = results.filter(
      (result) => result.status === 'fulfilled',
    );
    expect(successful).toHaveLength(1);
    await expect(
      service.rotateWeb(successful[0].value.refreshToken),
    ).rejects.toMatchObject({
      errorCode: 'INVALID_REFRESH_TOKEN',
    });
  });

  it('Access Token으로 재발급을 요청해도 세션 상태를 변경하지 않는다', async () => {
    const initial = await service.issueWeb(42, 0);

    await expect(service.rotateWeb(initial.accessToken)).rejects.toMatchObject({
      errorCode: 'INVALID_REFRESH_TOKEN',
    });
    expect(redis.eval).not.toHaveBeenCalled();
    await expect(
      service.rotateWeb(initial.refreshToken),
    ).resolves.toBeDefined();
  });

  it('앱 토큰의 웹 갱신을 거부하고 두 세션을 독립적으로 유지한다', async () => {
    const web = await service.issueWeb(42, 0);
    const app = await service.issueApp(42, 0);
    await expect(service.rotateWeb(app.refreshToken)).rejects.toMatchObject({
      errorCode: 'INVALID_REFRESH_TOKEN',
    });
    expect(redis.eval).not.toHaveBeenCalled();
    await expect(service.rotateWeb(web.refreshToken)).resolves.toBeDefined();
    expect(await jwt.verifyAsync(app.accessToken)).toMatchObject({
      channel: 'app',
    });
    const { sessionId, jti } = jwt.decode(app.refreshToken);
    expect(sessions.get(`refresh_session:${sessionId}`)).toBe(jti);
    const nextApp = await service.rotateApp(app.refreshToken);
    expect(nextApp.refreshToken).not.toBe(app.refreshToken);
    expect(nextApp.accessTokenExpireIn).toBe(3600);
    expect(nextApp.refreshExpiresAt).toEqual(app.refreshExpiresAt);
    expect(await jwt.verifyAsync(nextApp.accessToken)).toMatchObject({
      channel: 'app',
    });
  });

  it('앱 재발급에서 웹 토큰을 거부하고 앱 토큰의 재사용을 감지한다', async () => {
    const web = await service.issueWeb(42, 0);
    const app = await service.issueApp(42, 0);
    await expect(service.rotateApp(web.refreshToken)).rejects.toMatchObject({
      errorCode: 'INVALID_REFRESH_TOKEN',
    });
    expect(redis.eval).not.toHaveBeenCalled();
    const next = await service.rotateApp(app.refreshToken);
    for (const token of [app.refreshToken, next.refreshToken]) {
      await expect(service.rotateApp(token)).rejects.toMatchObject({
        errorCode: 'INVALID_REFRESH_TOKEN',
      });
    }
    await expect(service.rotateWeb(web.refreshToken)).resolves.toBeDefined();
  });

  it('로그아웃한 세션만 폐기하며 같은 로그아웃 요청을 반복할 수 있다', async () => {
    const web = await service.issueWeb(42, 0);
    const app = await service.issueApp(42, 0);

    await service.revokeRefreshSession(web.refreshToken, 'app');
    await service.revokeRefreshSession(web.accessToken, 'web');
    expect(redis.del).not.toHaveBeenCalled();

    await service.revokeRefreshSession(web.refreshToken, 'web');
    await service.revokeRefreshSession(web.refreshToken, 'web');
    await expect(service.rotateWeb(web.refreshToken)).rejects.toMatchObject({
      errorCode: 'INVALID_REFRESH_TOKEN',
    });
    await expect(service.rotateApp(app.refreshToken)).resolves.toBeDefined();
  });

  it('비밀번호가 바뀌면 해당 계정의 웹·앱 토큰만 갱신이 거부된다', async () => {
    const web = await service.issueWeb(42, 0);
    const app = await service.issueApp(42, 0);
    const other = await service.issueWeb(43, 0);
    const next = await service.issueApp(42, 1);
    users.existsBy.mockImplementation(async (where) => {
      if (Array.isArray(where)) return false;
      return where.passwordVersion === (where.id === 42 ? 1 : 0);
    });

    await expect(service.rotateWeb(web.refreshToken)).rejects.toMatchObject({
      errorCode: 'INVALID_REFRESH_TOKEN',
    });
    await expect(service.rotateApp(app.refreshToken)).rejects.toMatchObject({
      errorCode: 'INVALID_REFRESH_TOKEN',
    });
    await expect(service.rotateWeb(other.refreshToken)).resolves.toBeDefined();
    const rotated = await service.rotateApp(next.refreshToken);
    await expect(service.rotateApp(rotated.refreshToken)).resolves.toBeDefined();
  });
});
