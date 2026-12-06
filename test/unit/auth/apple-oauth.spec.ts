import { ConfigService } from '@nestjs/config';
import { generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthRepository, DuplicateAccountEmailError } from '../../../src/auth/auth.repository';
import { OAuthService } from '../../../src/auth/oauth.service';
import { Provider } from '../../../src/common/enums';
import { RedisService } from '../../../src/common/redis/redis.service';
import type { AccountLifecycleService } from '../../../src/auth/account-lifecycle.service';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = { ...publicKey.export({ format: 'jwk' }), kid: 'apple-key' };
const account = { id: 3, email: 'test@example.com', nickname: '홍길동' };

function identityToken(audience: string, overrides: Record<string, unknown> = {}) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'RS256', kid: key.kid });
  const payload = encode({
    aud: audience,
    iss: 'https://appleid.apple.com',
    exp: Math.floor(Date.now() / 1000) + 300,
    sub: 'apple-subject',
    email: account.email,
    email_verified: true,
    ...overrides,
  });
  const message = `${header}.${payload}`;
  return `${message}.${sign('sha256', Buffer.from(message), privateKey).toString('base64url')}`;
}

function setup() {
  const repository = {
    findProviderAccount: vi.fn().mockResolvedValue(null),
    createSocialAccount: vi.fn().mockResolvedValue(account),
    hasAgreement: vi.fn().mockResolvedValue(false),
  };
  const service = new OAuthService(
    repository as unknown as AuthRepository,
    {} as RedisService,
    new ConfigService({
      APPLE_WEB_CLIENT_ID: 'web-client',
      APPLE_APP_CLIENT_ID: 'app-client',
      APPLE_CLIENT_SECRET: 'test-secret',
      APPLE_REDIRECT_URI: 'https://api.example.com/api/v1/auth/apple/callback',
      APPLE_FRONTEND_URL: 'https://example.com',
    }),
    {} as AccountLifecycleService,
  );
  const fetch = vi.fn().mockImplementation(async () => Response.json({ keys: [key] }));
  vi.stubGlobal('fetch', fetch);
  return { service, fetch, repository };
}

describe('Apple OAuth', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('binds the form callback to the browser and exchanges its authorization code', async () => {
    const { service, fetch, repository } = setup();
    const { state, url } = service.startApple('prod');
    const params = new URL(url).searchParams;
    expect(params.get('response_mode')).toBe('form_post');
    expect(params.get('state')).toBe(state);
    const id_token = identityToken('web-client', { nonce: params.get('nonce') });
    const body = { code: 'apple-code', state, id_token };

    await expect(service.completeAppleCallback(body, null)).rejects.toMatchObject({
      errorCode: 'INVALID_STATE',
    });
    expect(fetch).not.toHaveBeenCalled();

    await expect(service.completeAppleCallback({
      ...body,
      id_token: identityToken('web-client', { nonce: 'wrong-nonce' }),
    }, state)).rejects.toMatchObject({ errorCode: 'INVALID_APPLE_TOKEN' });
    expect(fetch).toHaveBeenCalledOnce();
    fetch.mockClear();

    fetch.mockImplementationOnce(async () => Response.json({ keys: [key] }));
    fetch.mockImplementationOnce(async () => Response.json({ id_token }));
    await expect(service.completeAppleCallback(body, state)).resolves.toMatchObject({
      user: account,
      url: 'https://example.com/auth/apple/callback?isNewUser=true',
    });
    expect(String(fetch.mock.calls[1][0])).toBe('https://appleid.apple.com/auth/token');
    expect(fetch.mock.calls[1][1].body.get('code')).toBe('apple-code');
    expect(repository.createSocialAccount).toHaveBeenCalledOnce();
  });

  it('uses the signed email and Apple subject for app signup', async () => {
    const { service, repository } = setup();
    const user = JSON.stringify({ name: { firstName: '길동', lastName: '홍' }, email: 'other@example.com' });
    await expect(service.signinAppleApp(identityToken('app-client'), user))
      .resolves.toEqual({ user: account, isNewUser: true });
    expect(repository.createSocialAccount).toHaveBeenCalledWith(expect.objectContaining({
      provider: Provider.APPLE,
      providerId: 'apple-subject',
      email: account.email,
      nickname: '홍길동',
    }));
  });

  it('rejects expired tokens, altered signatures, and web tokens on the app endpoint', async () => {
    const { service, repository } = setup();
    await expect(service.signinAppleApp(identityToken('app-client', { exp: 1 }), undefined))
      .rejects.toMatchObject({ errorCode: 'APPLE_TOKEN_EXPIRED' });
    await expect(service.signinAppleApp(identityToken('web-client'), undefined))
      .rejects.toMatchObject({ errorCode: 'INVALID_APPLE_TOKEN' });
    const [header, payload, signature] = identityToken('app-client').split('.');
    const changed = `${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
    await expect(service.signinAppleApp(`${header}.${payload}.${changed}`, undefined))
      .rejects.toMatchObject({ errorCode: 'INVALID_APPLE_TOKEN' });
    expect(repository.findProviderAccount).not.toHaveBeenCalled();
  });

  it('returns the specified conflict for an email registered to another account', async () => {
    const { service, repository } = setup();
    repository.createSocialAccount.mockRejectedValue(new DuplicateAccountEmailError());
    await expect(service.signinAppleApp(identityToken('app-client'), undefined))
      .rejects.toMatchObject({ statusCode: 409, errorCode: 'EMAIL_ALREADY_EXISTS' });
  });
});
