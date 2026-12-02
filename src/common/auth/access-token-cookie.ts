import type { CookieOptions, Request } from 'express';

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
