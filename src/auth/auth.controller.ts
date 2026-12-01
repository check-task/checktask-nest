import {
  Body,
  Controller,
  HttpCode,
  ParseFilePipeBuilder,
  Post,
  UploadedFile,
  UseInterceptors,
  ValidationPipe,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBody,
  ApiConsumes,
  ApiExtraModels,
  ApiOperation,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { Public } from '../common/auth/decorators/public.decorator';
import { BadRequestError } from '../common/response/error/custom.error';
import { validationExceptionFactory } from '../common/response/error/validation-exception.factory';
import { SUCCESS_CODE } from '../common/response/success/success-code';
import { SendSignupEmailDto, SignupDto, VerifyEmailDto } from './auth.dto';
import { AuthService } from './auth.service';

@ApiTags('Auth')
@ApiExtraModels(SignupDto)
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Public()
  @Post('signup')
  @HttpCode(SUCCESS_CODE.CREATED.status)
  @ApiOperation({ summary: '자체 회원가입' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      allOf: [
        { $ref: getSchemaPath(SignupDto) },
        { properties: { profileImage: { type: 'string', format: 'binary' } } },
      ],
    },
  })
  @UseInterceptors(
    FileInterceptor('profileImage', {
      limits: { fileSize: 100 * 1024 * 1024 },
    }),
  )
  async signup(
    @Body(
      new ValidationPipe({
        expectedType: SignupDto,
        transform: true,
        whitelist: true,
        exceptionFactory: (errors) =>
          new BadRequestError(
            'INVALID_INPUT',
            '입력값 형식이 올바르지 않습니다.',
            validationExceptionFactory(errors).data,
          ),
      }),
    )
    body: unknown,
    @UploadedFile(
      new ParseFilePipeBuilder()
        .addFileTypeValidator({
          fileType: /^image\/(jpeg|png|gif|webp|heic|heif)$/,
        })
        .build({
          fileIsRequired: false,
          exceptionFactory: () =>
            new BadRequestError(
              'INVALID_INPUT',
              '지원하는 프로필 이미지 형식이 아닙니다.',
            ),
        }),
    )
    profileImage?: { buffer: Buffer; mimetype: string },
  ) {
    await this.authService.signup(body as SignupDto, profileImage);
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
  async IsEmail(@Body() dto: SendSignupEmailDto) {
    const result = await this.authService.IsEmail(dto.email);
    return { message: '이메일 중복 체크 성공', data: { isDuplicate: result } };
  }
}
