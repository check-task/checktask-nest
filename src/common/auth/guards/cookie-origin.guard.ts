import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { ForbiddenError } from '../../response/error/custom.error';

const TRUSTED_ORIGINS = new Set([
  'https://checktask.kr',
  'https://www.checktask.kr',
  'https://api.checktask.kr',
  'https://dev.checktask.kr',
]);

export function assertCookieOrigin(request: Request): void {
  const origin = request.headers.origin;
  const isLocalOrigin =
    process.env.NODE_ENV !== 'production' &&
    (origin === 'http://localhost:3000' || origin === 'http://localhost:8000');

  if (!isLocalOrigin && (!origin || !TRUSTED_ORIGINS.has(origin))) {
    throw new ForbiddenError('FORBIDDEN', '허용되지 않은 요청 출처입니다.');
  }
}

@Injectable()
export class CookieOriginGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    assertCookieOrigin(context.switchToHttp().getRequest<Request>());
    return true;
  }
}
