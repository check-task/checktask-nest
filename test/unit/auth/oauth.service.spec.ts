import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import type { DataSource, Repository } from 'typeorm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthRepository } from '../../../src/auth/auth.repository';
import { AuthController } from '../../../src/auth/auth.controller';
import type { AuthService } from '../../../src/auth/auth.service';
import type { AuthTokenService } from '../../../src/common/auth/auth-token.service';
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
        KAKAO_FRONTEND_LOCAL_URL: 'http://localhost:3000/auth/complete',
        APPLE_FRONTEND_LOCAL_URL: 'http://localhost:3000',
      }),
    );
    return { service, redis };
  }

  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['kakao', 'access_denied', 'KAKAO_AUTH_CANCELLED'],
    ['apple', 'user_cancelled_authorize', 'APPLE_AUTH_CANCELLED'],
  ] as const)('redirects a validated %s cancellation and clears only its state cookie', async (provider, error, errorCode) => {
    const { service } = setup();
    const issueWeb = vi.fn();
    const controller = new AuthController(
      {} as AuthService,
      service,
      { issueWeb } as unknown as AuthTokenService,
    );
    const state = `local.${'a'.repeat(64)}`;
    const cookieName = `__Host-${provider}_oauth_state`;
    const response = { clearCookie: vi.fn(), redirect: vi.fn() };
    const complete = (cookie?: string) => {
      const request = { headers: { cookie } } as Request;
      const res = response as unknown as Response;
      return provider === 'kakao'
        ? controller.completeKakaoCallback({ state, error }, request, res)
        : controller.completeAppleCallback({ state, error }, request, res);
    };

    await expect(complete()).rejects.toMatchObject({ errorCode: 'INVALID_STATE' });
    expect(response.redirect).not.toHaveBeenCalled();
    expect(response.clearCookie).not.toHaveBeenCalled();

    await complete(`${cookieName}=${state}`);
    expect(response.clearCookie).toHaveBeenCalledExactlyOnceWith(
      cookieName,
      expect.objectContaining({ sameSite: provider === 'apple' ? 'none' : 'lax' }),
    );
    const url = `http://localhost:3000/login?error=${errorCode}`;
    expect(response.redirect).toHaveBeenCalledExactlyOnceWith(
      ...(provider === 'apple' ? [303, url] : [url]),
    );
    expect(issueWeb).not.toHaveBeenCalled();
  });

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
