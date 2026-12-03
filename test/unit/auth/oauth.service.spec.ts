import { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KakaoService } from '../../../src/auth/oauth.service';
import type { RedisService } from '../../../src/common/redis/redis.service';

describe('KakaoService OAuth state', () => {
  function setup() {
    const redis = {
      get: vi.fn().mockResolvedValue(null),
      setIfNotExists: vi.fn().mockResolvedValue(true),
    };
    const service = new KakaoService(
      new ConfigService({
        KAKAO_CLIENT_ID: 'test-key',
        KAKAO_APP_ID: '123',
        KAKAO_REDIRECT_URI:
          'https://api.example.com/api/v1/auth/kakao/callback',
        KAKAO_FRONTEND_URL: 'https://example.com/auth/complete',
      }),
      redis as unknown as RedisService,
      {} as DataSource,
    );
    return { service, redis };
  }

  afterEach(() => vi.unstubAllGlobals());

  it('rejects an app token issued for another Kakao app before looking up the user', async () => {
    const { service } = setup();
    const fetch = vi.fn().mockResolvedValue(
      Response.json({ id: 1, app_id: 456, expires_in: 3600 }),
    );
    vi.stubGlobal('fetch', fetch);

    await expect(service.signinApp('sdk-token')).rejects.toMatchObject({
      errorCode: 'INVALID_KAKAO_TOKEN',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('binds the authorization request to an unpredictable state', () => {
    const { service } = setup();
    const { state, url } = service.start(undefined);
    expect(new URL(url).searchParams.get('state')).toBe(state);
    expect(state).toMatch(/^prod\.[a-f0-9]{64}$/);
    expect(service.start('prod').state).not.toBe(state);
  });

  it('rejects a callback from a different browser before contacting Kakao', async () => {
    const { service } = setup();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { state } = service.start('prod');

    await expect(
      service.callback('code', state, service.start('prod').state, undefined),
    ).rejects.toMatchObject({ errorCode: 'INVALID_STATE' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a concurrent callback that cannot reserve the code', async () => {
    const { service, redis } = setup();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    redis.setIfNotExists.mockResolvedValue(false);
    const { state } = service.start('prod');

    await expect(
      service.callback('code', state, state, undefined),
    ).rejects.toMatchObject({ errorCode: 'DUPLICATED_CALLBACK' });
    expect(fetch).not.toHaveBeenCalled();
  });
});
