import { ParseFilePipeBuilder, ValidationPipe } from '@nestjs/common';
import { BadRequestError } from '../common/response/error/custom.error';
import { validationExceptionFactory } from '../common/response/error/validation-exception.factory';
import {
  ChangePasswordDto,
  SigninReqDto,
  SignupDto,
  VerifyCurrentPasswordDto,
} from './auth.dto';

// 회원가입 본문은 전용 Pipe에서 검증해 레거시 INVALID_INPUT 응답을 유지한다.
export type SignupBody = Readonly<SignupDto>;

export const signupBodyPipe = new ValidationPipe({
  expectedType: SignupDto,
  transform: true,
  whitelist: true,
  exceptionFactory: (errors) =>
    new BadRequestError(
      'INVALID_INPUT',
      '입력값 형식이 올바르지 않습니다.',
      validationExceptionFactory(errors).data,
    ),
});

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

export type SigninBody = Readonly<SigninReqDto>;

export const signinBodyPipe = new ValidationPipe({
  expectedType: SigninReqDto,
  transform: true,
  whitelist: true,
  exceptionFactory: (errors) =>
    new BadRequestError(
      'INVALID_INPUT',
      errors.some(({ property }) => property === 'email')
        ? '유효한 이메일 형식이 아닙니다.'
        : '비밀번호를 입력해 주세요.',
    ),
});

export type VerifyCurrentPasswordBody = Readonly<VerifyCurrentPasswordDto>;

export const verifyCurrentPasswordBodyPipe = new ValidationPipe({
  expectedType: VerifyCurrentPasswordDto,
  transform: true,
  whitelist: true,
  exceptionFactory: () =>
    new BadRequestError('INVALID_INPUT', '비밀번호를 입력해 주세요.'),
});

export type ChangePasswordBody = Readonly<ChangePasswordDto>;

export const changePasswordBodyPipe = new ValidationPipe({
  expectedType: ChangePasswordDto,
  transform: true,
  whitelist: true,
  exceptionFactory: () =>
    new BadRequestError(
      'INVALID_INPUT',
      '현재 비밀번호와 새 비밀번호를 입력해 주세요.',
    ),
});
