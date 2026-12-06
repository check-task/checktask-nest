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
      new Date(Date.now() - 7 * 86_400_000),
    );
    await expect(
      service.issueRestoreToken(account, 'web'),
    ).rejects.toMatchObject({ errorCode: 'USER_NOT_FOUND' });
    expect(redis.set).not.toHaveBeenCalled();
  });
});

describe('AccountLifecycleService final cleanup', () => {
  afterEach(() => vi.unstubAllGlobals());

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
    const source = {
      getRepository: () => ({ find: async () => [{ id: user.id }] }),
      transaction: async (run: (manager: EntityManager) => unknown) =>
        run(manager as unknown as EntityManager),
    };
    const deleteProfileImage = vi.fn();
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
      {} as TaskService,
      { deleteProfileImage } as unknown as S3Service,
    );

    await service.purgeExpiredAccounts();
    expect(manager.delete).not.toHaveBeenCalledWith(User, user.id);
    await service.purgeExpiredAccounts();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(deleteProfileImage).toHaveBeenCalledWith(user.profileImage);
    expect(manager.delete).toHaveBeenCalledWith(User, user.id);
  });
});
