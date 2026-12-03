import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import {
  ACCESS_TOKEN_COOKIE_OPTIONS,
  readCookie,
} from '../common/auth/access-token-cookie';
import {
  CurrentUser,
  type UserPayload,
} from '../common/auth/decorators/current-user.decorator';
import { Public } from '../common/auth/decorators/public.decorator';
import { SUCCESS_CODE } from '../common/response/success/success-code';
import { clearAuthCookies, setAuthCookies } from './auth-cookie';
import { AuthTokenService } from './auth-token.service';
import { KakaoAppSigninDto, SocialAgreementDto } from './oauth.dto';
import { KakaoService, KAKAO_FLOW_TTL } from './oauth.service';

const STATE_COOKIE = '__Host-kakao_oauth_state';

@ApiTags('Auth')
@Controller('auth')
export class KakaoController {
  constructor(
    private readonly kakao: KakaoService,
    private readonly authTokens: AuthTokenService,
  ) {}

  @Public()
  @Get('kakao')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '카카오 웹 로그인 시작' })
  @ApiQuery({ name: 'state', required: false, enum: ['prod', 'local'] })
  start(@Query('state') target: unknown, @Res() response: Response): void {
    const { url, state } = this.kakao.start(target);
    response.cookie(STATE_COOKIE, state, {
      ...ACCESS_TOKEN_COOKIE_OPTIONS,
      maxAge: KAKAO_FLOW_TTL * 1000,
    });
    response.redirect(url);
  }

  @Public()
  @Get('kakao/callback')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({ summary: '카카오 웹 로그인 콜백' })
  @ApiQuery({ name: 'code', required: true, type: String })
  @ApiQuery({ name: 'state', required: true, type: String })
  async callback(
    @Query('code') code: unknown,
    @Query('state') state: unknown,
    @Query('error') error: unknown,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    const result = await this.kakao.callback(
      code,
      state,
      readCookie(request, STATE_COOKIE),
      error,
    );
    if (result.user) {
      const { id, passwordVersion } = result.user;
      setAuthCookies(
        response,
        await this.authTokens.issueWeb(id, passwordVersion),
      );
    } else {
      clearAuthCookies(response);
    }
    response.clearCookie(STATE_COOKIE, ACCESS_TOKEN_COOKIE_OPTIONS);
    response.redirect(result.url);
  }

  @Public()
  @Post('app/signin/kakao')
  @HttpCode(SUCCESS_CODE.OK.status)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '카카오 앱 로그인' })
  async signinApp(@Body() dto: KakaoAppSigninDto) {
    const { user, isNewUser } = await this.kakao.signinApp(
      dto.kakaoAccessToken,
    );
    const { id, email, nickname, passwordVersion } = user;
    const { accessToken, refreshToken, accessTokenExpireIn } =
      await this.authTokens.issueApp(id, passwordVersion);
    return {
      message: '카카오 앱 로그인이 완료되었습니다.',
      data: {
        accessToken,
        refreshToken,
        accessTokenExpireIn,
        isNewUser,
        user: { id, email, nickname },
      },
    };
  }

  @Post('agreement')
  @HttpCode(SUCCESS_CODE.OK.status)
  @ApiBearerAuth()
  @ApiOperation({ summary: '소셜 회원 최초 이용약관 동의' })
  async agree(
    @CurrentUser() user: UserPayload,
    @Body() dto: SocialAgreementDto,
  ) {
    await this.kakao.agree(user.id, dto);
    return { message: '약관 동의가 완료되었습니다.', data: null };
  }
}
