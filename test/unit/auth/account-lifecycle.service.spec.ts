import { ConfigService } from '@nestjs/config';
import type { DataSource, EntityManager } from 'typeorm';
import { AccountLifecycleService } from '../../../src/auth/account-lifecycle.service';
import type { AuthTokenService } from '../../../src/common/auth/auth-token.service';
import type { RedisService } from '../../../src/common/redis/redis.service';
import type { S3Service } from '../../../src/common/s3/s3.service';
import type { TaskService } from '../../../src/tasks/task.service';
import { Provider } from '../../../src/common/enums';
import { User } from '../../../src/users/entities/user.entity';

describe('AccountLifecycleService restore', () => {
  function setup(deletedAt = new Date()) {
    const account = {
      id: 12,
      deletedAt: deletedAt as Date | null,
      passwordVersion: 3,
    };
    const store = new Map<string, string>();
    const redis = {
      set: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
      }),
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      del: vi.fn(async (key: string) => {
        store.delete(key);
      }),
    };
    const manager = {
      findOne: vi.fn(async () => account),
      update: vi.fn(async () => {
        account.deletedAt = null;
      }),
    };
    const tokens = {
      issueApp: vi.fn(async () => ({})),
      issueWeb: vi.fn(async () => ({})),
    };
    const service = new AccountLifecycleService(
      {
        transaction: async (run: (manager: EntityManager) => unknown) =>
          run(manager as unknown as EntityManager),
      } as DataSource,
      redis as unknown as RedisService,
      tokens as unknown as AuthTokenService,
      new ConfigService(),
      {} as TaskService,
      {} as S3Service,
    );
    return { service, account, redis, tokens };
  }

  it('binds the grant to the original channel and accepts it once', async () => {
    const { service, account, redis, tokens } = setup();
    const token = await service.issueRestoreToken(account, 'app');
    expect(redis.set).toHaveBeenCalledWith(
      expect.stringMatching(/^restore_token:[a-f0-9]{64}$/),
      expect.any(String),
      300,
    );
    await expect(service.restore(token)).resolves.toMatchObject({
      channel: 'app',
    });
    expect(tokens.issueApp).toHaveBeenCalledExactlyOnceWith(12, 3);
    expect(tokens.issueWeb).not.toHaveBeenCalled();
    expect(account.deletedAt).toBeNull();
    await expect(service.restore(token)).rejects.toMatchObject({
      errorCode: 'INVALID_TOKEN',
    });
  });

  it('rejects an unused grant from an earlier withdrawal', async () => {
    const { service, account, tokens } = setup();
    const token = await service.issueRestoreToken(account, 'web');
    account.passwordVersion++;
    await expect(service.restore(token)).rejects.toMatchObject({
      errorCode: 'INVALID_TOKEN',
    });
    expect(tokens.issueWeb).not.toHaveBeenCalled();
  });

  it('refuses to issue a grant at the seven-day boundary', async () => {
    const { service, account, redis } = setup(
      new Date('2026-12-07T15:00:00+09:00'),
    );
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(Date.parse('2026-12-13T23:59:59+09:00'));
      const token = await service.issueRestoreToken(account, 'web');
      expect(redis.set).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.any(String),
        1,
      );

      now.mockReturnValue(Date.parse('2026-12-14T00:00:00+09:00'));
      await expect(
        service.issueRestoreToken(account, 'web'),
      ).rejects.toMatchObject({ errorCode: 'USER_NOT_FOUND' });
      await expect(service.restore(token)).rejects.toMatchObject({
        errorCode: 'INVALID_TOKEN',
      });
    } finally {
      now.mockRestore();
    }
  });
});

describe('AccountLifecycleService Apple withdrawal', () => {
  it('allows Apple withdrawal without a token and returns manual unlink instructions', async () => {
    const users = {
      findOne: vi.fn().mockResolvedValue({ provider: Provider.APPLE }),
      update: vi.fn().mockResolvedValue({ affected: 1 }),
    };
    const manager = { getRepository: () => users };
    const source = {
      transaction: async (run: (manager: EntityManager) => unknown) =>
        run(manager as unknown as EntityManager),
    };
    const redis = { get: vi.fn().mockResolvedValue(null) };
    const removeUserFromTasks = vi.fn();
    const service = new AccountLifecycleService(
      source as unknown as DataSource,
      redis as unknown as RedisService,
      {} as AuthTokenService,
      new ConfigService(),
      { removeUserFromTasks } as unknown as TaskService,
      {} as S3Service,
    );

    await expect(service.withdraw(12, 0)).resolves.toContain(
      '채택 연결을 직접 해제할 수 있습니다',
    );
    expect(removeUserFromTasks).not.toHaveBeenCalled();

    redis.get.mockResolvedValueOnce(
      JSON.stringify({
        clientId: 'apple-client',
        refreshToken: 'apple-refresh-token',
      }),
    );
    await expect(service.withdraw(12, 0)).resolves.toBe(
      '애플 회원 탈퇴가 완료되었습니다.',
    );
    expect(removeUserFromTasks).not.toHaveBeenCalled();
  });
});

describe('AccountLifecycleService Apple token storage', () => {
  it.each(['web', 'app'] as const)(
    'skips the %s token write if the user was permanently deleted',
    async (channel) => {
      const findOne = vi.fn().mockResolvedValue(null);
      const redis = { set: vi.fn() };
      const service = new AccountLifecycleService(
        {
          transaction: async (run: (manager: EntityManager) => unknown) =>
            run({ findOne } as unknown as EntityManager),
        } as DataSource,
        redis as unknown as RedisService,
        {} as AuthTokenService,
        new ConfigService(),
        {} as TaskService,
        {} as S3Service,
      );

      await service.rememberAppleToken(12, channel, 'client', 'refresh');

      expect(findOne).toHaveBeenCalledWith(User, {
        select: { id: true },
        where: { id: 12, provider: Provider.APPLE },
        withDeleted: true,
        lock: { mode: 'pessimistic_read' },
      });
      expect(redis.set).not.toHaveBeenCalled();
    },
  );
});

describe('AccountLifecycleService final cleanup', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('deletes an Apple account without a revocation token', async () => {
    const id = 12;
    const manager = {
      findOne: vi.fn().mockResolvedValue({ id, provider: Provider.APPLE }),
      find: vi.fn().mockResolvedValue([]),
      delete: vi.fn(),
    };
    const source = {
      getRepository: () => ({ find: async () => [{ id }] }),
      transaction: async (run: (manager: EntityManager) => unknown) =>
        run(manager as unknown as EntityManager),
    };
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const service = new AccountLifecycleService(
      source as unknown as DataSource,
      {
        get: vi.fn().mockResolvedValue(null),
        del: vi.fn(),
      } as unknown as RedisService,
      {} as AuthTokenService,
      new ConfigService(),
      { removeUserFromTasks: vi.fn() } as unknown as TaskService,
      { deleteProfileImage: vi.fn() } as unknown as S3Service,
    );

    await service.purgeExpiredAccounts();

    expect(fetch).not.toHaveBeenCalled();
    expect(manager.delete).toHaveBeenCalledWith(User, id);
  });

  it('retries a failed Apple revocation and remembers success if DB deletion needs a retry', async () => {
    const id = 12;
    const key = 'apple_refresh_token:app:12';
    const store = new Map<string, string>();
    const redis = {
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      set: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
      }),
      del: vi.fn(async (key: string) => {
        store.delete(key);
      }),
    };
    const manager = {
      findOne: vi.fn().mockResolvedValue({ id, provider: Provider.APPLE }),
      find: vi.fn().mockResolvedValue([]),
      delete: vi.fn((entity: unknown) => {
        if (entity === User) throw new Error('temporary DB failure');
      }),
    };
    const source = {
      getRepository: () => ({ find: async () => [{ id }] }),
      transaction: async (run: (manager: EntityManager) => unknown) =>
        run(manager as unknown as EntityManager),
    };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const service = new AccountLifecycleService(
      source as unknown as DataSource,
      redis as unknown as RedisService,
      {} as AuthTokenService,
      new ConfigService({ APPLE_APP_CLIENT_SECRET: 'test-secret' }),
      { removeUserFromTasks: vi.fn() } as unknown as TaskService,
      { deleteProfileImage: vi.fn() } as unknown as S3Service,
    );

    await service.rememberAppleToken(id, 'app', 'test-client', 'test-refresh');
    await service.purgeExpiredAccounts();
    expect(manager.delete).not.toHaveBeenCalledWith(User, id);
    expect(store.get(key)).toContain('test-refresh');

    await service.purgeExpiredAccounts();
    expect(store.get(key)).toBe('revoked');

    manager.delete.mockImplementation(() => undefined);
    await service.purgeExpiredAccounts();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(manager.delete).toHaveBeenCalledWith(User, id);
    expect(store.has(key)).toBe(false);
  });

  it('keeps a failed unlink eligible for the next batch and then deletes the account', async () => {
    const user = {
      id: 12,
      provider: Provider.KAKAO,
      providerId: '42',
      profileImage: 'profile/image.png',
    };
    const manager = {
      findOne: vi.fn().mockResolvedValue(user),
      find: vi.fn().mockResolvedValue([]),
      delete: vi.fn(),
    };
    const find = vi.fn().mockResolvedValue([{ id: user.id }]);
    const source = {
      getRepository: () => ({ find }),
      transaction: async (run: (manager: EntityManager) => unknown) =>
        run(manager as unknown as EntityManager),
    };
    const deleteProfileImage = vi.fn();
    const removeUserFromTasks = vi.fn();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ code: -101 }, { status: 400 }));
    vi.stubGlobal('fetch', fetch);
    const service = new AccountLifecycleService(
      source as unknown as DataSource,
      {} as RedisService,
      {} as AuthTokenService,
      new ConfigService({ KAKAO_ADMIN_KEY: 'test-key' }),
      { removeUserFromTasks } as unknown as TaskService,
      { deleteProfileImage } as unknown as S3Service,
    );

    vi.spyOn(Date, 'now').mockReturnValue(
      Date.parse('2026-12-14T00:00:00+09:00'),
    );
    await service.purgeExpiredAccounts();
    expect(find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          deletedAt: expect.objectContaining({
            type: 'lessThan',
            value: new Date('2026-12-08T00:00:00+09:00'),
          }),
        },
      }),
    );
    expect(manager.delete).not.toHaveBeenCalledWith(User, user.id);
    await service.purgeExpiredAccounts();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(removeUserFromTasks).toHaveBeenCalledTimes(2);
    expect(removeUserFromTasks).toHaveBeenCalledWith(manager, user.id);
    expect(deleteProfileImage).toHaveBeenCalledWith(user.profileImage);
    expect(manager.delete).toHaveBeenCalledWith(User, user.id);
  });
});
