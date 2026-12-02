import { applyDecorators, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiExtraModels, getSchemaPath } from '@nestjs/swagger';
import { SignupDto } from './auth.dto';

export function SignupMultipart() {
  return applyDecorators(
    ApiExtraModels(SignupDto),
    ApiConsumes('multipart/form-data'),
    ApiBody({
      schema: {
        allOf: [
          { $ref: getSchemaPath(SignupDto) },
          { properties: { profileImage: { type: 'string', format: 'binary' } } },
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
