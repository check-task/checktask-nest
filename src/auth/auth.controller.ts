import {
  Body,
  Controller,
  Header,
  HttpCode,
  Patch,
  Post,
  Req,
  Res,
  UploadedFile,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiHeader,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ExtractJwt } from 'passport-jwt';
import type { Request, Response } from 'express';
import {
  extractAccessTokenCookie,
  readCookie,
} from '../common/auth/access-token-cookie';
import {
  CurrentUser,
  type UserPayload,
} from '../common/auth/decorators/current-user.decorator';
import { Public } from '../common/auth/decorators/public.decorator';
import {
  assertCookieOrigin,
  CookieOriginGuard,
} from '../common/auth/guards/cookie-origin.guard';
import { SUCCESS_CODE } from '../common/response/success/success-code';
import {
  clearAuthCookies,
  REFRESH_TOKEN_COOKIE,
  setAuthCookies,
} from './auth-cookie';
import { AuthTokenService } from './auth-token.service';
import { SignupMultipart } from './auth.decorator';
import {
  AppRefreshResDto,
  AppSigninResDto,
  ChangePasswordDto,
  ConfirmPasswordResetDto,
  SendSignupEmailDto,
  SigninReqDto,
  SigninResDto,
  VerifyEmailDto,
  VerifyCurrentPasswordDto,
} from './auth.dto';
import {
  type ChangePasswordBody,
  changePasswordBodyPipe,
  type ConfirmPasswordResetBody,
  confirmPasswordResetBodyPipe,
  type PasswordResetEmailBody,
  passwordResetEmailBodyPipe,
  type SigninBody,
  type SignupBody,
  signinBodyPipe,
  signupBodyPipe,
  signupProfileImagePipe,
  type VerifyCurrentPasswordBody,
  verifyCurrentPasswordBodyPipe,
  type VerifyPasswordResetEmailBody,
  verifyPasswordResetEmailBodyPipe,
} from './auth.pipe';
import { AuthService } from './auth.service';

const extractBearerToken = ExtractJwt.fromAuthHeaderAsBearerToken();

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly authTokens: AuthTokenService,
  ) {}

  @Public()
  @Post('signup')
  @HttpCode(SUCCESS_CODE.CREATED.status)
  @ApiOperation({ summary: '자체 회원가입' })
  @SignupMultipart()
  async signup(
    @Body(signupBodyPipe) body: SignupBody,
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
  @ApiOperation({ summary: '자체 로그인' })
  @ApiBody({ type: SigninReqDto })
  @UseGuards(CookieOriginGuard)
  async loginByEmail(
    @Body(signinBodyPipe) dto: SigninBody,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ message: string; data: SigninResDto }> {
    const { user, passwordVersion } =
      await this.authService.verifyEmailCredentials(dto.email, dto.password);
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
    @Body(signinBodyPipe) dto: SigninBody,
  ): Promise<{ message: string; data: AppSigninResDto }> {
    const { user, passwordVersion } =
      await this.authService.verifyEmailCredentials(dto.email, dto.password);
    const { accessToken, refreshToken, accessTokenExpireIn } =
      await this.authTokens.issueApp(user.id, passwordVersion);
    return {
      message: '앱 로그인이 완료되었습니다.',
      data: { accessToken, refreshToken, accessTokenExpireIn, user },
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
    @Body(verifyCurrentPasswordBodyPipe) dto: VerifyCurrentPasswordBody,
  ) {
    await this.authService.verifyCurrentPassword(
      user.id,
      dto.password,
    );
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
    @Body(changePasswordBodyPipe) dto: ChangePasswordBody,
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
    @Body(passwordResetEmailBodyPipe) dto: PasswordResetEmailBody,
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
    @Body(verifyPasswordResetEmailBodyPipe) dto: VerifyPasswordResetEmailBody,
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
    @Body(confirmPasswordResetBodyPipe) dto: ConfirmPasswordResetBody,
  ) {
    await this.authService.confirmPasswordReset(dto.resetToken, dto.newPassword);
    return {
      message: '비밀번호가 재설정되었습니다. 새 비밀번호로 로그인해 주세요.',
      data: null,
    };
  }
}
