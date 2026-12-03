import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Allow, IsBoolean, ValidateIf } from 'class-validator';

export class KakaoAppSigninDto {
  @ApiProperty({ type: String })
  @Allow()
  kakaoAccessToken?: unknown;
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
