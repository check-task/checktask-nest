import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ACCESS_TOKEN_COOKIE } from '../../../../../src/common/auth/access-token-cookie';
import { CookieOriginGuard } from '../../../../../src/common/auth/guards/cookie-origin.guard';
import { UnauthorizedError } from '../../../../../src/common/response/error/custom.error';
import { JwtAuthGuard } from '../../../../../src/common/auth/guards/jwt-auth.guard';

describe('쿠키 인증 요청 출처 검증', () => {
  function context(origin?: string): ExecutionContext {
    return {
      getHandler: () => context,
      getClass: () => JwtAuthGuard,
      switchToHttp: () => ({
        getRequest: () => ({
          method: 'POST',
          headers: { origin, cookie: `${ACCESS_TOKEN_COOKIE}=token` },
        }),
      }),
    } as ExecutionContext;
  }

  it('프론트 출처의 로그인을 허용한다', () => {
    const guard = new CookieOriginGuard();
    expect(guard.canActivate(context('https://checktask.kr'))).toBe(true);
  });

  it.each([undefined, 'null', 'https://untrusted.checktask.kr'])(
    '허용되지 않은 출처 %s의 로그인과 쿠키 인증 POST를 거부한다',
    (origin) => {
      const loginGuard = new CookieOriginGuard();
      const jwtGuard = new JwtAuthGuard(new Reflector());
      expect(() => loginGuard.canActivate(context(origin))).toThrow(
        '허용되지 않은 요청 출처입니다.',
      );
      expect(() => jwtGuard.canActivate(context(origin))).toThrow(
        '허용되지 않은 요청 출처입니다.',
      );
    },
  );
});

describe('JwtAuthGuard.handleRequest', () => {
  const guard = new JwtAuthGuard(new Reflector());
  const expired = Object.assign(new Error('jwt expired'), {
    name: 'TokenExpiredError',
  });
  const invalid = Object.assign(new Error('invalid signature'), {
    name: 'JsonWebTokenError',
  });

  const errorCodeOf = (info: unknown) => {
    try {
      guard.handleRequest(null, false, info);
    } catch (e) {
      expect(e).toBeInstanceOf(UnauthorizedError);
      return (e as UnauthorizedError).errorCode;
    }
    throw new Error('예외가 발생하지 않음');
  };

  it('검증된 사용자는 그대로 반환한다', () => {
    const user = { id: 1 };
    expect(guard.handleRequest(null, user, undefined)).toBe(user);
  });

  it('토큰이 없으면 TOKEN_NOT_FOUND', () => {
    expect(errorCodeOf(new Error('No auth token'))).toBe('TOKEN_NOT_FOUND');
  });

  it('토큰이 만료되면 TOKEN_EXPIRED', () => {
    expect(errorCodeOf(expired)).toBe('TOKEN_EXPIRED');
  });

  it('그 외 검증 실패는 UNAUTHORIZED', () => {
    expect(errorCodeOf(invalid)).toBe('UNAUTHORIZED');
  });
});
