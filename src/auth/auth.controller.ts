import { Body, Controller, HttpCode, Post, UploadedFile } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../common/auth/decorators/public.decorator';
import { SUCCESS_CODE } from '../common/response/success/success-code';
import { SignupMultipart } from './auth.decorator';
import { SendSignupEmailDto, SigninReqDto, VerifyEmailDto } from './auth.dto';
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
  constructor(private readonly authService: AuthService) {}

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
  async loginByEmail(@Body(signinBodyPipe) dto: SigninBody) {
    const result = await this.authService.loginByEmail(dto.email, dto.password);
    return { message: '로그인이 완료되었습니다.', data: result };
  }
}
