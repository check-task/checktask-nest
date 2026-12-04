import { ConfigService } from '@nestjs/config';
import type { DataSource, Repository } from 'typeorm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthRepository } from '../../../src/auth/auth.repository';
import { OAuthService } from '../../../src/auth/oauth.service';
import type { User } from '../../../src/users/entities/user.entity';
import type { RedisService } from '../../../src/common/redis/redis.service';

describe('OAuthService OAuth state', () => {
  function setup() {
    const redis = {
      get: vi.fn().mockResolvedValue(null),
      setIfNotExists: vi.fn().mockResolvedValue(true),
    };
    const service = new OAuthService(
      new AuthRepository({} as Repository<User>, {} as DataSource),
      redis as unknown as RedisService,
      new ConfigService({
        KAKAO_CLIENT_ID: 'test-key',
        KAKAO_APP_ID: '123',
        KAKAO_REDIRECT_URI:
          'https://api.example.com/api/v1/auth/kakao/callback',
        KAKAO_FRONTEND_URL: 'https://example.com/auth/complete',
      }),
    );
    return { service, redis };
  }

  afterEach(() => vi.unstubAllGlobals());

  it('rejects an app token issued for another Kakao app before looking up the user', async () => {
    const { service } = setup();
    const fetch = vi
      .fn()
      .mockResolvedValue(
        Response.json({ id: 1, app_id: 456, expires_in: 3600 }),
      );
    vi.stubGlobal('fetch', fetch);

    await expect(service.signinKakaoApp('sdk-token')).rejects.toMatchObject({
      errorCode: 'INVALID_KAKAO_TOKEN',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('binds the authorization request to an unpredictable state', () => {
    const { service } = setup();
    const { state, url } = service.startKakao(undefined);
    expect(new URL(url).searchParams.get('state')).toBe(state);
    expect(state).toMatch(/^prod\.[a-f0-9]{64}$/);
    expect(service.startKakao('prod').state).not.toBe(state);
  });

  it.each([
    [401, 'INVALID_KAKAO_TOKEN'],
    [503, 'INTERNAL_SERVER_ERROR'],
  ])('maps Kakao status %i to %s', async (status, errorCode) => {
    const { service } = setup();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(null, { status })),
    );

    await expect(service.signinKakaoApp('sdk-token')).rejects.toMatchObject({
      errorCode,
    });
  });

  it('rejects a callback from a different browser before contacting Kakao', async () => {
    const { service } = setup();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { state } = service.startKakao('prod');

    await expect(
      service.completeKakaoCallback(
        'code',
        state,
        service.startKakao('prod').state,
        undefined,
      ),
    ).rejects.toMatchObject({ errorCode: 'INVALID_STATE' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a concurrent callback that cannot reserve the code', async () => {
    const { service, redis } = setup();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    redis.setIfNotExists.mockResolvedValue(false);
    const { state } = service.startKakao('prod');

    await expect(
      service.completeKakaoCallback('code', state, state, undefined),
    ).rejects.toMatchObject({ errorCode: 'DUPLICATED_CALLBACK' });
    expect(fetch).not.toHaveBeenCalled();
    expect(redis.setIfNotExists).toHaveBeenCalledOnce();
  });

  it('recognizes a duplicate callback after its state cookie was cleared', async () => {
    const { service, redis } = setup();
    redis.get.mockResolvedValue('1');
    const { state } = service.startKakao('prod');

    await expect(
      service.completeKakaoCallback('code', state, null, undefined),
    ).rejects.toMatchObject({ errorCode: 'DUPLICATED_CALLBACK' });
    expect(redis.setIfNotExists).not.toHaveBeenCalled();
  });
});
