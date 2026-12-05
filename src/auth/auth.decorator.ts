import { applyDecorators, Body, ParseFilePipeBuilder, type Type, UseInterceptors, type ValidationError, ValidationPipe } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiExtraModels, getSchemaPath } from '@nestjs/swagger';
import { BadRequestError } from '../common/response/error/custom.error';
import { validationExceptionFactory } from '../common/response/error/validation-exception.factory';
import { ChangePasswordDto, ConfirmPasswordResetDto, SendSignupEmailDto, SigninReqDto, SignupDto, VerifyCurrentPasswordDto, VerifyEmailDto } from './auth.dto';

export function SignupMultipart() {
  return applyDecorators(
    ApiExtraModels(SignupDto),
    ApiConsumes('multipart/form-data'),
    ApiBody({
      schema: {
        allOf: [
          { $ref: getSchemaPath(SignupDto) },
          {
            properties: { profileImage: { type: 'string', format: 'binary' } },
          },
        ],
      },
    }),
    UseInterceptors(
      FileInterceptor('profileImage', {
        limits: { fileSize: 100 * 1024 * 1024 },
      }),
    ),
  );
}

/** 요청별 레거시 오류 응답을 유지하면서 DTO를 검증한다. */
function validatedBody(
  expectedType: Type<unknown>,
  exceptionFactory: (errors: ValidationError[]) => BadRequestError,
) {
  return Body(
    new ValidationPipe({
      expectedType,
      transform: true,
      whitelist: true,
      exceptionFactory,
    }),
  );
}

export const SignupBody = validatedBody(
  SignupDto,
  (errors) =>
    new BadRequestError(
      'INVALID_INPUT',
      '입력값 형식이 올바르지 않습니다.',
      validationExceptionFactory(errors).data,
    ),
);

export const SigninBody = validatedBody(
  SigninReqDto,
  (errors) =>
    new BadRequestError(
      'INVALID_INPUT',
      errors.some(({ property }) => property === 'email')
        ? '유효한 이메일 형식이 아닙니다.'
        : '비밀번호를 입력해 주세요.',
    ),
);

export const VerifyCurrentPasswordBody = validatedBody(
  VerifyCurrentPasswordDto,
  () => new BadRequestError('INVALID_INPUT', '비밀번호를 입력해 주세요.'),
);

export const ChangePasswordBody = validatedBody(
  ChangePasswordDto,
  () =>
    new BadRequestError(
      'INVALID_INPUT',
      '현재 비밀번호와 새 비밀번호를 입력해 주세요.',
    ),
);

export const PasswordResetEmailBody = validatedBody(
  SendSignupEmailDto,
  () => new BadRequestError('INVALID_EMAIL', '유효한 이메일 형식이 아닙니다.'),
);

export const VerifyPasswordResetEmailBody = validatedBody(
  VerifyEmailDto,
  () =>
    new BadRequestError(
      'INVALID_INPUT',
      '이메일과 6자리 인증코드를 확인해 주세요.',
    ),
);

export const ConfirmPasswordResetBody = validatedBody(
  ConfirmPasswordResetDto,
  (errors) =>
    errors.some(({ property }) => property === 'resetToken')
      ? new BadRequestError('INVALID_TOKEN', '유효하지 않은 재설정 토큰입니다.')
      : new BadRequestError(
          'INVALID_INPUT',
          '새 비밀번호는 8~20자여야 합니다.',
        ),
);

export const signupProfileImagePipe = new ParseFilePipeBuilder()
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
  });
