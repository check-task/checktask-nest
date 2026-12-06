import type { CookieOptions, Request, Response } from 'express';
import type { AuthTokenService } from './auth-token.service';

export const ACCESS_TOKEN_COOKIE = '__Host-access_token';
export const ACCESS_TOKEN_COOKIE_OPTIONS: CookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
  path: '/',
};

export function extractAccessTokenCookie(request: Request): string | null {
  return readCookie(request, ACCESS_TOKEN_COOKIE);
}

export function readCookie(request: Request, name: string): string | null {
  const prefix = `${name}=`;
  const cookie = request.headers.cookie
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  return cookie?.slice(prefix.length) || null;
}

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
