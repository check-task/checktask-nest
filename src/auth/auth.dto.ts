import { ApiProperty, ApiPropertyOptional, PickType } from '@nestjs/swagger';
import { Allow, IsBoolean, IsEmail, IsNotEmpty, IsOptional, IsString, IsUUID, Length, Matches, MaxLength, ValidateIf } from 'class-validator';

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

export class SignupDto {
  @ApiProperty({ example: 'example@example.com', maxLength: 50 })
  @IsEmail()
  @MaxLength(50)
  email: string;

  @ApiProperty({ format: 'password', minLength: 1 })
  @IsString()
  @IsNotEmpty()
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

export class SigninReqDto {
  @ApiProperty({ example: 'example@example.com', maxLength: 50 })
  @IsEmail()
  @MaxLength(50)
  email: string;

  @ApiProperty({ format: 'password', minLength: 1 })
  @IsString()
  @IsNotEmpty()
  password: string;
}

export class SigninUserDto {
  @ApiProperty()
  id: number;

  @ApiProperty()
  email: string;

  @ApiProperty()
  nickname: string;
}

export class SigninResDto {
  @ApiProperty({ type: SigninUserDto })
  user: SigninUserDto;
}

export class AppRefreshResDto {
  @ApiProperty()
  accessToken: string;

  @ApiProperty()
  refreshToken: string;

  @ApiProperty({ example: 3600, description: 'Access Token 유효 기간(초)' })
  accessTokenExpireIn: number;
}

export class AppSigninResDto extends AppRefreshResDto {
  @ApiProperty({ type: SigninUserDto })
  user: SigninUserDto;
}

export class OAuthAppSigninResDto extends PickType(AppSigninResDto, [
  'accessToken',
  'refreshToken',
  'user',
] as const) {
  @ApiProperty()
  isNewUser: boolean;
}

export class VerifyCurrentPasswordDto {
  @ApiProperty({ format: 'password', minLength: 1 })
  @IsString()
  @IsNotEmpty()
  password: string;
}

export class ChangePasswordDto {
  @ApiProperty({ format: 'password', minLength: 1 })
  @IsString()
  @IsNotEmpty()
  currentPassword: string;

  @ApiProperty({ format: 'password', minLength: 1 })
  @IsString()
  @IsNotEmpty()
  newPassword: string;
}

export class ConfirmPasswordResetDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID('4')
  resetToken: string;

  @ApiProperty({ format: 'password', minLength: 1 })
  @IsString()
  @IsNotEmpty()
  newPassword: string;
}

export class KakaoAppSigninDto {
  @ApiProperty({ type: String })
  @Allow()
  kakaoAccessToken?: unknown;
}

export class OAuthCallbackDto {
  @ApiProperty({ type: String })
  @Allow()
  code?: unknown;

  @ApiProperty({ type: String })
  @Allow()
  state?: unknown;

  @ApiPropertyOptional({ type: String })
  @Allow()
  error?: unknown;
}

export class AppleCallbackDto extends OAuthCallbackDto {
  @ApiProperty({ type: String })
  @Allow()
  id_token?: unknown;

  @ApiPropertyOptional({ type: String })
  @Allow()
  user?: unknown;
}

export class AppleAppSigninDto {
  @ApiProperty({ type: String })
  @Allow()
  identityToken?: unknown;

  @ApiPropertyOptional({ type: String })
  @Allow()
  authorizationCode?: unknown;

  @ApiPropertyOptional({ type: String })
  @Allow()
  user?: unknown;
}

export class SocialAgreementDto {
  @ApiProperty()
  @ValidateIf((_dto, value: unknown) => value !== undefined)
  @IsBoolean()
  isTermsAgreed?: boolean;

  @ApiPropertyOptional({ default: false })
  @ValidateIf((_dto, value: unknown) => value !== undefined)
  @IsBoolean()
  isThirdParty?: boolean;

  @ApiPropertyOptional({ default: false })
  @ValidateIf((_dto, value: unknown) => value !== undefined)
  @IsBoolean()
  isMarketing?: boolean;
}
