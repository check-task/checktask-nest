import type { Response } from 'express';
import {
  ACCESS_TOKEN_COOKIE,
  ACCESS_TOKEN_COOKIE_OPTIONS,
} from '../common/auth/access-token-cookie';
import type { AuthTokenService } from './auth-token.service';

export const REFRESH_TOKEN_COOKIE = '__Host-refresh_token';

export function clearAuthCookies(response: Response): void {
  response.clearCookie(ACCESS_TOKEN_COOKIE, ACCESS_TOKEN_COOKIE_OPTIONS);
  response.clearCookie(REFRESH_TOKEN_COOKIE, ACCESS_TOKEN_COOKIE_OPTIONS);
}

export function setAuthCookies(
  response: Response,
  tokens: Awaited<ReturnType<AuthTokenService['rotateWeb']>>,
): void {
  response.setHeader('Cache-Control', 'no-store');
  response.cookie(
    ACCESS_TOKEN_COOKIE,
    tokens.accessToken,
    ACCESS_TOKEN_COOKIE_OPTIONS,
  );
  response.cookie(REFRESH_TOKEN_COOKIE, tokens.refreshToken, {
    ...ACCESS_TOKEN_COOKIE_OPTIONS,
    expires: tokens.refreshExpiresAt,
  });
}
