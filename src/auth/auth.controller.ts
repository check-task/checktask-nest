import {
  Body,
  Controller,
  HttpCode,
  Post,
  Req,
  Res,
  UploadedFile,
  UseGuards,
} from '@nestjs/common';
import { ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { readCookie } from '../common/auth/access-token-cookie';
import { Public } from '../common/auth/decorators/public.decorator';
import { CookieOriginGuard } from '../common/auth/guards/cookie-origin.guard';
import { SUCCESS_CODE } from '../common/response/success/success-code';
import { REFRESH_TOKEN_COOKIE, setAuthCookies } from './auth-cookie';
import { AuthTokenService } from './auth-token.service';
import { SignupMultipart } from './auth.decorator';
import {
  SendSignupEmailDto,
  SigninReqDto,
  SigninResDto,
  VerifyEmailDto,
} from './auth.dto';
import {
  type SigninBody,
  type SignupBody,
  signinBodyPipe,
  signupBodyPipe,
  signupProfileImagePipe,
} from './auth.pipe';
import { AuthService } from './auth.service';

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
    const { tokens, user } = await this.authService.loginByEmail(
      dto.email,
      dto.password,
    );
    setAuthCookies(response, tokens);
    return { message: '로그인이 완료되었습니다.', data: { user } };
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
    const tokens = await this.authTokens.rotate(
      readCookie(request, REFRESH_TOKEN_COOKIE),
    );
    setAuthCookies(response, tokens);
    return { message: '토큰이 재발급되었습니다.', data: null };
  }
}
