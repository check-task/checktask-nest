import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import type { DataSource } from 'typeorm';
import { ACCESS_TOKEN_COOKIE } from '../../../../../src/common/auth/auth-cookie';
import { UnauthorizedError } from '../../../../../src/common/response/error/custom.error';
import { JwtStrategy } from '../../../../../src/common/auth/strategies/jwt.strategy';

describe('JwtStrategy.validate', () => {
  const existsBy = vi.fn().mockResolvedValue(true);
  const strategy = new JwtStrategy(
    new ConfigService({ JWT_SECRET: 'test-secret' }),
    { getRepository: () => ({ existsBy }) } as unknown as DataSource,
  );

  const web = {
    headers: { cookie: `${ACCESS_TOKEN_COOKIE}=token` },
  } as Request;
  const app = { headers: { authorization: 'Bearer token' } } as Request;

  it('발급 경로와 일치하는 인증 수단만 허용한다', async () => {
    await expect(strategy.validate(web, { id: 1, channel: 'web' })).resolves.toEqual({
      id: 1,
    });
    await expect(strategy.validate(app, { id: 1, channel: 'app' })).resolves.toEqual({
      id: 1,
    });
    await expect(strategy.validate(web, { id: 1, channel: 'app' })).rejects.toThrow(
      UnauthorizedError,
    );
    await expect(strategy.validate(app, { id: 1, channel: 'web' })).rejects.toThrow(
      UnauthorizedError,
    );
    await expect(strategy.validate(app, { id: 1 })).rejects.toThrow(UnauthorizedError);
  });

  it('id가 정수가 아니면 UnauthorizedError', async () => {
    await expect(strategy.validate(web, { channel: 'web' })).rejects.toThrow(
      UnauthorizedError,
    );
    await expect(
      strategy.validate(web, { channel: 'web', id: '1' as unknown as number }),
    ).rejects.toThrow(UnauthorizedError);
  });

  it('탈퇴했거나 토큰 버전이 바뀐 사용자를 거부한다', async () => {
    existsBy.mockResolvedValueOnce(false);
    await expect(strategy.validate(app, { id: 1, channel: 'app', passwordVersion: 3 }))
      .rejects.toThrow(UnauthorizedError);
    expect(existsBy).toHaveBeenLastCalledWith({ id: 1, passwordVersion: 3 });
  });
});
