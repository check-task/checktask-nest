import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, Matches, MaxLength } from 'class-validator';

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
