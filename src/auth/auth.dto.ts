import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, MaxLength } from 'class-validator';

export class SendSignupEmailDto {
  @ApiProperty({ example: 'example@example.com', maxLength: 50 })
  @IsEmail()
  @MaxLength(50)
  email: string;
}
