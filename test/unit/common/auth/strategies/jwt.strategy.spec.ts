import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { ACCESS_TOKEN_COOKIE } from '../../../../../src/common/auth/access-token-cookie';
import { UnauthorizedError } from '../../../../../src/common/response/error/custom.error';
import { JwtStrategy } from '../../../../../src/common/auth/strategies/jwt.strategy';

describe('JwtStrategy.validate', () => {
  const strategy = new JwtStrategy(
    new ConfigService({ JWT_SECRET: 'test-secret' }),
  );

  const web = {
    headers: { cookie: `${ACCESS_TOKEN_COOKIE}=token` },
  } as Request;
  const app = { headers: { authorization: 'Bearer token' } } as Request;

  it('발급 경로와 일치하는 인증 수단만 허용한다', () => {
    expect(strategy.validate(web, { id: 1, channel: 'web' })).toEqual({
      id: 1,
    });
    expect(strategy.validate(app, { id: 1, channel: 'app' })).toEqual({
      id: 1,
    });
    expect(() => strategy.validate(web, { id: 1, channel: 'app' })).toThrow(
      UnauthorizedError,
    );
    expect(() => strategy.validate(app, { id: 1, channel: 'web' })).toThrow(
      UnauthorizedError,
    );
    expect(() => strategy.validate(app, { id: 1 })).toThrow(UnauthorizedError);
  });

  it('id가 정수가 아니면 UnauthorizedError', () => {
    expect(() => strategy.validate(web, { channel: 'web' })).toThrow(
      UnauthorizedError,
    );
    expect(() =>
      strategy.validate(web, { channel: 'web', id: '1' as unknown as number }),
    ).toThrow(UnauthorizedError);
  });
});
