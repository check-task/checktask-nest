import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import type { Request } from 'express';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { Provider } from '../../enums';
import { UnauthorizedError } from '../../response/error/custom.error';
import { extractAccessTokenCookie } from '../auth-cookie';
import { UserPayload } from '../decorators/current-user.decorator';

export type AuthChannel = 'web' | 'app';

export interface AccessTokenPayload {
  id: number;
  channel: AuthChannel;
  provider: Provider | null; // 소셜 로그인이 아니면 null
  providerId: string | null;
}

export const extractBearerToken = ExtractJwt.fromAuthHeaderAsBearerToken();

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
  constructor(config: ConfigService) {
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
  validate(
    request: Request,
    payload: Partial<AccessTokenPayload>,
  ): UserPayload {
    const credential = readAccessCredential(request);
    if (
      !credential ||
      payload.channel !== credential.channel ||
      !Number.isInteger(payload.id)
    ) {
      throw new UnauthorizedError('UNAUTHORIZED', '유효하지 않은 토큰입니다.');
    }
    return { id: payload.id as number };
  }
}
