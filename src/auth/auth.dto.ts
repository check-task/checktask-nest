import { ApiProperty } from '@nestjs/swagger';
import {
  IsEmail,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
} from 'class-validator';

export class SendSignupEmailDto {
  @ApiProperty({ example: 'example@example.com', maxLength: 50 })
  @IsEmail()
  @MaxLength(50)
  email: string;
}

export class VerifyEmailDto {
  @ApiProperty({ example: 'example@example.com', maxLength: 50 })
  @IsEmail()
  @MaxLength(50)
  email: string;

  @ApiProperty({ example: '001234', minLength: 6, maxLength: 6 })
  @Matches(/^[0-9]{6}$/, { message: '인증코드는 숫자 6자리여야 합니다.' })
  code: string;
}

export class SignupDto extends SendSignupEmailDto {
  @ApiProperty({ minLength: 8, maxLength: 20, format: 'password' })
  @IsString()
  @Length(8, 20)
  @Matches(/[!@#$%^&*(),.?":{}|<>]/, {
    message: '비밀번호에 특수문자가 포함되어야 합니다.',
  })
  password: string;

  @ApiProperty({ minLength: 1, maxLength: 30 })
  @IsString()
  @Length(1, 30)
  nickname: string;

  @ApiProperty({ required: false, maxLength: 20 })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  phoneNum?: string;
}
