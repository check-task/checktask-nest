import { Body, Controller, Delete, Get, Header, HttpCode, Patch, Post, Query, Req, Res, UnsupportedMediaTypeException, UploadedFile, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiHeader, ApiInternalServerErrorResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { ACCESS_TOKEN_COOKIE_OPTIONS, clearAuthCookies, extractAccessTokenCookie, readCookie, REFRESH_TOKEN_COOKIE, setAuthCookies } from '../common/auth/auth-cookie';
import { CurrentUser, type UserPayload } from '../common/auth/decorators/current-user.decorator';
import { Public } from '../common/auth/decorators/public.decorator';
import { assertCookieOrigin, CookieOriginGuard } from '../common/auth/guards/cookie-origin.guard';
import { WithdrawalRoute } from '../common/auth/guards/jwt-auth.guard';
import { extractBearerToken, type AuthChannel } from '../common/auth/strategies/jwt.strategy';
import { SUCCESS_CODE } from '../common/response/success/success-code';
import { AuthTokenService } from '../common/auth/auth-token.service';
import { ChangePasswordBody, ConfirmPasswordResetBody, PasswordResetEmailBody, SigninBody, SignupBody, SignupMultipart, signupProfileImagePipe, VerifyCurrentPasswordBody, VerifyPasswordResetEmailBody } from './auth.decorator';
import { AppleAppSigninDto, AppleCallbackDto, AppRefreshResDto, ChangePasswordDto, ConfirmPasswordResetDto, KakaoAppSigninDto, OAuthCallbackDto, SocialAgreementDto, SendSignupEmailDto, SigninReqDto, SignupDto, VerifyEmailDto, VerifyCurrentPasswordDto } from './auth.dto';
import { AuthService } from './auth.service';
import { AccountLifecycleService } from './account-lifecycle.service';
import { KAKAO_FLOW_TTL, OAuthService } from './oauth.service';

const STATE_COOKIE = '__Host-kakao_oauth_state';
const APPLE_STATE_COOKIE = '__Host-apple_oauth_state';
const APPLE_STATE_COOKIE_OPTIONS = {
  ...ACCESS_TOKEN_COOKIE_OPTIONS,
  // Apple이 다른 사이트에서 form_post 콜백을 보낸다.
  sameSite: 'none' as const,
};
const APPLE_FLOW_TTL_MS = 600_000;

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly oauthService: OAuthService,
    private readonly authTokens: AuthTokenService,
    private readonly lifecycle: AccountLifecycleService,
  ) {}

  @Public()
  @Post('signup')
  @HttpCode(SUCCESS_CODE.CREATED.status)
  @ApiOperation({ summary: '자체 회원가입' })
  @ApiInternalServerErrorResponse({ description: 'SIGNUP_FAILED — 회원가입 처리 실패' })
  @SignupMultipart()
  async signup(
    @SignupBody body: Readonly<SignupDto>,
    @UploadedFile(signupProfileImagePipe)
    profileImage?: { buffer: Buffer; mimetype: string },
  ) {
    await this.authService.signup(body, profileImage);
    return { message: '회원가입이 완료되었습니다.', data: null };
  }

  @Public()
  @Post('email/send')
  @HttpCode(SUCCESS_CODE.OK.status)
  @ApiOperation({ summary: '이메일 인증코드 발송' })
  async sendSignupEmail(@Body() dto: SendSignupEmailDto) {
    await this.authService.sendSignupEmail(dto.email);
    return { message: '인증코드가 발송되었습니다.', data: null };
  }

  @Public()
  @Post('email/resend')
  @HttpCode(SUCCESS_CODE.OK.status)
  @ApiOperation({ summary: '이메일 인증코드 재발송' })
  async reSendSignupEmail(@Body() dto: SendSignupEmailDto) {
    await this.authService.sendSignupEmail(dto.email);
    return { message: '인증코드가 재발송되었습니다.', data: null };
  }

  @Public()
  @Post('email/verify')
  @HttpCode(SUCCESS_CODE.OK.status)
  @ApiOperation({ summary: '자체 회원가입 인증코드 인증' })
  async verifyEmail(@Body() dto: VerifyEmailDto) {
    await this.authService.verifyEmail(dto.email, dto.code);
    return { message: '이메일 인증이 완료되었습니다.', data: null };
  }

  @Public()
  @Post('check-email')
  @HttpCode(SUCCESS_CODE.OK.status)
  @ApiOperation({ summary: '이메일 중복 체크' })
  async checkEmail(@Body() dto: SendSignupEmailDto) {
    const result = await this.authService.checkEmail(dto.email);
    return { message: '이메일 중복 체크 성공', data: { isDuplicate: result } };
  }

  @Public()
  @Post('signin')
  @HttpCode(SUCCESS_CODE.OK.status)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '자체 로그인' })
  @ApiBody({ type: SigninReqDto })
  @UseGuards(CookieOriginGuard)
  async loginByEmail(
    @SigninBody dto: Readonly<SigninReqDto>,
    @Res({ passthrough: true }) response: Response,
  ) {
    const { user, passwordVersion, deletedAt } =
      await this.authService.verifyEmailCredentials(dto.email, dto.password);
    if (deletedAt) {
      clearAuthCookies(response);
      return this.withdrawnSignin({ id: user.id, passwordVersion, deletedAt }, 'web');
    }
    setAuthCookies(
      response,
      await this.authTokens.issueWeb(user.id, passwordVersion),
    );
    return { message: '로그인이 완료되었습니다.', data: { user } };
  }

  @Public()
  @Post('app/signin')
  @HttpCode(SUCCESS_CODE.OK.status)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '모바일 자체 로그인' })
  @ApiBody({ type: SigninReqDto })
  async loginByEmailForApp(
    @SigninBody dto: Readonly<SigninReqDto>,
  ) {
    const { user, passwordVersion, deletedAt } =
      await this.authService.verifyEmailCredentials(dto.email, dto.password);
    if (deletedAt) return this.withdrawnSignin({ id: user.id, passwordVersion, deletedAt }, 'app');
    const { accessToken, refreshToken, accessTokenExpireIn } =
      await this.authTokens.issueApp(user.id, passwordVersion);
    return {
      message: '앱 로그인이 완료되었습니다.',
      data: { accessToken, refreshToken, accessTokenExpireIn, user },
    };
  }

  @Delete('withdraw')
  @WithdrawalRoute(true)
  @HttpCode(SUCCESS_CODE.OK.status)
  @ApiBearerAuth()
  @ApiOperation({ summary: '통합 회원탈퇴' })
  async withdraw(
    @CurrentUser() user: UserPayload,
    @Res({ passthrough: true }) response: Response,
  ) {
    const message = await this.lifecycle.withdraw(user.id, user.passwordVersion ?? 0);
    clearAuthCookies(response);
    return { message, data: null };
  }

  @Public()
  @Post('restore')
  @HttpCode(SUCCESS_CODE.OK.status)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '1회용 복구 토큰으로 계정 복구 및 로그인' })
  @ApiConsumes('application/json')
  @ApiBody({ schema: { type: 'object', required: ['token'], properties: { token: { type: 'string' } } } })
  async restore(
    @Body('token') token: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    if (token !== undefined && !request.is('application/json')) {
      throw new UnsupportedMediaTypeException();
    }
    const { channel, tokens } = await this.lifecycle.restore(token);
    const { accessToken, refreshToken, accessTokenExpireIn } = tokens;
    if (channel === 'web') setAuthCookies(response, tokens);
    return {
      message: '계정이 복구되었으며 로그인되었습니다.',
      data: {
        accessToken,
        accessTokenExpireIn,
        ...(channel === 'app' ? { refreshToken } : {}),
      },
    };
  }

  private async withdrawnSignin(
    user: Parameters<AccountLifecycleService['issueRestoreToken']>[0],
    channel: AuthChannel,
  ) {
    const restoreToken = await this.lifecycle.issueRestoreToken(user, channel);
    return {
      message: '탈퇴 처리된 계정입니다. 복구 토큰을 사용해 복구할 수 있습니다.',
      data: { withdrawnUser: true, restoreToken },
    };
  }

  @Public()
  @Post('refresh')
  @HttpCode(SUCCESS_CODE.OK.status)
  @ApiOperation({ summary: '인증 토큰 재발급' })
  @UseGuards(CookieOriginGuard)
  async refresh(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const tokens = await this.authTokens.rotateWeb(
      readCookie(request, REFRESH_TOKEN_COOKIE),
    );
    setAuthCookies(response, tokens);
    return { message: '토큰이 재발급되었습니다.', data: null };
  }

  @Public()
  @Post('app/refresh')
  @HttpCode(SUCCESS_CODE.OK.status)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '모바일 인증 토큰 재발급' })
  @ApiHeader({
    name: 'Authorization',
    required: true,
    description: 'Bearer <Refresh Token>',
  })
  async refreshForApp(
    @Req() request: Request,
  ): Promise<{ message: string; data: AppRefreshResDto }> {
    const { accessToken, refreshToken, accessTokenExpireIn } =
      await this.authTokens.rotateApp(extractBearerToken(request));
    return {
      message: '토큰이 재발급되었습니다.',
      data: { accessToken, refreshToken, accessTokenExpireIn },
    };
  }

  @Public()
  @Post('logout')
  @HttpCode(SUCCESS_CODE.OK.status)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '웹·앱 통합 로그아웃' })
  @ApiHeader({
    name: 'Authorization',
    required: false,
    description: '앱: Bearer <Refresh Token>',
  })
  async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const bearerToken = extractBearerToken(request);
    const refreshCookie = readCookie(request, REFRESH_TOKEN_COOKIE);
    if (bearerToken) {
      await this.authTokens.revokeRefreshSession(bearerToken, 'app');
    } else if (
      request.headers.origin ||
      refreshCookie ||
      extractAccessTokenCookie(request)
    ) {
      assertCookieOrigin(request);
      await this.authTokens.revokeRefreshSession(refreshCookie, 'web');
      clearAuthCookies(response);
    }
    return { message: '로그아웃이 완료되었습니다.', data: null };
  }

  @Post('password/verify')
  @HttpCode(SUCCESS_CODE.OK.status)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '기존 비밀번호 확인' })
  @ApiBearerAuth()
  @ApiBody({ type: VerifyCurrentPasswordDto })
  async verifyCurrentPassword(
    @CurrentUser() user: UserPayload,
    @VerifyCurrentPasswordBody dto: Readonly<VerifyCurrentPasswordDto>,
  ) {
    await this.authService.verifyCurrentPassword(user.id, dto.password);
    return { message: '비밀번호가 확인되었습니다.', data: null };
  }

  @Patch('password')
  @HttpCode(SUCCESS_CODE.OK.status)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '자체 계정 비밀번호 변경' })
  @ApiBearerAuth()
  @ApiBody({ type: ChangePasswordDto })
  async changePassword(
    @CurrentUser() user: UserPayload,
    @ChangePasswordBody dto: Readonly<ChangePasswordDto>,
    @Res({ passthrough: true }) response: Response,
  ) {
    await this.authService.changePassword(
      user.id,
      dto.currentPassword,
      dto.newPassword,
    );
    clearAuthCookies(response);
    return {
      message: '비밀번호가 변경되었습니다. 다시 로그인해 주세요.',
      data: null,
    };
  }

  @Public()
  @Post('password/reset/send')
  @HttpCode(SUCCESS_CODE.OK.status)
  @ApiOperation({ summary: '비번 찾기 인증코드 발송' })
  @ApiBody({ type: SendSignupEmailDto })
  async sendPasswordResetEmail(
    @PasswordResetEmailBody dto: Readonly<SendSignupEmailDto>,
  ) {
    await this.authService.sendPasswordResetEmail(dto.email);
    return {
      message: '비밀번호 재설정 인증코드가 발송되었습니다.',
      data: null,
    };
  }

  @Public()
  @Post('password/reset/verify')
  @HttpCode(SUCCESS_CODE.OK.status)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '비번 찾기 인증코드 검증' })
  @ApiBody({ type: VerifyEmailDto })
  async verifyPasswordResetEmail(
    @VerifyPasswordResetEmailBody dto: Readonly<VerifyEmailDto>,
  ) {
    const resetToken = await this.authService.verifyPasswordResetEmail(
      dto.email,
      dto.code,
    );
    return { message: '인증이 완료되었습니다.', data: { resetToken } };
  }

  @Public()
  @Post('password/reset/confirm')
  @HttpCode(SUCCESS_CODE.OK.status)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '자체 계정 비밀번호 찾기' })
  @ApiBody({ type: ConfirmPasswordResetDto })
  async confirmPasswordReset(
    @ConfirmPasswordResetBody dto: Readonly<ConfirmPasswordResetDto>,
  ) {
    await this.authService.confirmPasswordReset(
      dto.resetToken,
      dto.newPassword,
    );
    return {
      message: '비밀번호가 재설정되었습니다. 새 비밀번호로 로그인해 주세요.',
      data: null,
    };
  }

  @Public()
  @Get('kakao')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '카카오 웹 로그인 시작' })
  @ApiQuery({ name: 'state', required: false, enum: ['prod', 'local'] })
  startKakao(@Query('state') target: unknown, @Res() response: Response): void {
    const { url, state } = this.oauthService.startKakao(target);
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
  @ApiOperation({
    summary: '카카오 웹 로그인 콜백',
    description: '로그인 취소 시 프론트엔드 /login?error=KAKAO_AUTH_CANCELLED로 이동합니다.',
  })
  async completeKakaoCallback(
    @Query() { code, state, error }: OAuthCallbackDto,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    const result = await this.oauthService.completeKakaoCallback(
      code,
      state,
      readCookie(request, STATE_COOKIE),
      error,
    );
    response.clearCookie(STATE_COOKIE, ACCESS_TOKEN_COOKIE_OPTIONS);
    if (result.user?.deletedAt) {
      clearAuthCookies(response);
      response.json({
        resultType: 'SUCCESS',
        ...(await this.withdrawnSignin(result.user, 'web')),
      });
      return;
    }
    if (result.user) {
      const { id, passwordVersion } = result.user;
      setAuthCookies(
        response,
        await this.authTokens.issueWeb(id, passwordVersion),
      );
    }
    response.redirect(result.url);
  }

  @Public()
  @Post('app/signin/kakao')
  @HttpCode(SUCCESS_CODE.OK.status)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '카카오 앱 로그인' })
  async signinKakaoApp(
    @Body() dto: KakaoAppSigninDto,
  ) {
    const { user, isNewUser } = await this.oauthService.signinKakaoApp(
      dto.kakaoAccessToken,
    );
    if (user.deletedAt) return this.withdrawnSignin(user, 'app');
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

  @Public()
  @Get('apple')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '애플 웹 로그인 시작' })
  @ApiQuery({ name: 'state', required: false, enum: ['prod', 'local'] })
  startApple(@Query('state') target: unknown, @Res() response: Response): void {
    const { url, state } = this.oauthService.startApple(target);
    response.cookie(APPLE_STATE_COOKIE, state, {
      ...APPLE_STATE_COOKIE_OPTIONS,
      maxAge: APPLE_FLOW_TTL_MS,
    });
    response.redirect(url);
  }

  @Public()
  @Post('apple/callback')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    summary: '애플 웹 로그인 콜백',
    description: '로그인 취소 시 프론트엔드 /login?error=APPLE_AUTH_CANCELLED로 이동합니다.',
  })
  @ApiConsumes('application/x-www-form-urlencoded')
  async completeAppleCallback(
    @Body() body: AppleCallbackDto = {},
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    const { user, url } = await this.oauthService.completeAppleCallback(
      body,
      readCookie(request, APPLE_STATE_COOKIE),
    );
    response.clearCookie(APPLE_STATE_COOKIE, APPLE_STATE_COOKIE_OPTIONS);
    if (user?.deletedAt) {
      clearAuthCookies(response);
      response.json({
        resultType: 'SUCCESS',
        ...(await this.withdrawnSignin(user, 'web')),
      });
      return;
    }
    if (user) {
      setAuthCookies(response, await this.authTokens.issueWeb(user.id, user.passwordVersion));
    }
    response.redirect(303, url);
  }

  @Public()
  @Post('app/signin/apple')
  @HttpCode(SUCCESS_CODE.OK.status)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '애플 앱 로그인' })
  async signinAppleApp(
    @Body() dto: AppleAppSigninDto = {},
  ) {
    const { user, isNewUser } = await this.oauthService.signinAppleApp(
      dto.identityToken,
      dto.user,
      dto.authorizationCode,
    );
    if (user.deletedAt) return this.withdrawnSignin(user, 'app');
    const { id, email, nickname, passwordVersion } = user;
    const { accessToken, refreshToken } = await this.authTokens.issueApp(id, passwordVersion);
    return {
      message: '애플 앱 로그인이 완료되었습니다.',
      data: { accessToken, refreshToken, isNewUser, user: { id, email, nickname } },
    };
  }

  @Post('agreement')
  @HttpCode(SUCCESS_CODE.OK.status)
  @ApiBearerAuth()
  @ApiOperation({ summary: '소셜 회원 최초 이용약관 동의' })
  async agreeToSocialTerms(
    @CurrentUser() user: UserPayload,
    @Body() dto: SocialAgreementDto,
  ) {
    await this.oauthService.agreeToSocialTerms(user.id, dto);
    return { message: '약관 동의가 완료되었습니다.', data: null };
  }
}
