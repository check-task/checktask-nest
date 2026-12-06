import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import type { Request } from 'express';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { User } from '../../../users/entities/user.entity';
import { Provider } from '../../enums';
import { BadRequestError, UnauthorizedError } from '../../response/error/custom.error';
import { extractAccessTokenCookie } from '../auth-cookie';
import { UserPayload } from '../decorators/current-user.decorator';

export type AuthChannel = 'web' | 'app';

export interface AccessTokenPayload {
  id: number;
  channel: AuthChannel;
  passwordVersion?: number;
  provider: Provider | null; // 소셜 로그인이 아니면 null
  providerId: string | null;
}

export const extractBearerToken = ExtractJwt.fromAuthHeaderAsBearerToken();
export const WITHDRAWAL_REQUEST = Symbol('WITHDRAWAL_REQUEST');
type JwtRequest = Request & { [WITHDRAWAL_REQUEST]?: boolean };

export function readAccessCredential(
  request: Request,
): { token: string; channel: AuthChannel } | null {
  const bearer = extractBearerToken(request);
  if (bearer) return { token: bearer, channel: 'app' };
  const cookie = extractAccessTokenCookie(request);
  return cookie ? { token: cookie, channel: 'web' } : null;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(config: ConfigService, @InjectDataSource() private readonly dataSource: DataSource) {
    super({
      jwtFromRequest: (request: Request) =>
        readAccessCredential(request)?.token ?? null,
      passReqToCallback: true,
      secretOrKey: config.getOrThrow<string>('JWT_SECRET'),
    });
  }

  /**
   * 검증된 토큰 payload를 request.user에 담길 형태로 변환한다.
   * @throws UnauthorizedError - 사용자 ID 또는 토큰의 발급 경로가 유효하지 않을 때
   */
  async validate(
    request: JwtRequest,
    payload: Partial<AccessTokenPayload>,
  ): Promise<UserPayload> {
    const credential = readAccessCredential(request);
    if (
      !credential ||
      payload.channel !== credential.channel ||
      !Number.isInteger(payload.id)
    ) {
      throw new UnauthorizedError('UNAUTHORIZED', '유효하지 않은 토큰입니다.');
    }
    const users = this.dataSource.getRepository(User);
    const passwordVersion = payload.passwordVersion ?? 0;
    if (request[WITHDRAWAL_REQUEST]) {
      const user = await users.findOne({ where: { id: payload.id }, withDeleted: true });
      if (user?.deletedAt && user.passwordVersion === passwordVersion + 1) {
        throw new BadRequestError('ALREADY_WITHDRAWN', '이미 탈퇴 처리된 사용자입니다.');
      }
      if (user && !user.deletedAt && user.passwordVersion === passwordVersion) {
        return { id: user.id, passwordVersion };
      }
      throw new UnauthorizedError('UNAUTHORIZED', '유효하지 않은 토큰입니다.');
    }
    const active = await users.existsBy({ id: payload.id, passwordVersion });
    if (!active) throw new UnauthorizedError('UNAUTHORIZED', '유효하지 않은 토큰입니다.');
    return { id: payload.id as number };
  }
}
