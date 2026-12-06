import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AUTH_SESSION_ACCOUNT_LOOKUP, AuthTokenService } from '../common/auth/auth-token.service';
import { JwtAuthModule } from '../common/auth/jwt-auth.module';
import { RedisModule } from '../common/redis/redis.module';
import { User } from '../users/entities/user.entity';
import { AuthController } from './auth.controller';
import { AuthRepository } from './auth.repository';
import { AuthService } from './auth.service';
import { OAuthService } from './oauth.service';
import { AccountLifecycleService } from './account-lifecycle.service';
import { TaskModule } from '../tasks/task.module';

@Module({
  imports: [JwtAuthModule, RedisModule, TypeOrmModule.forFeature([User]), TaskModule],
  controllers: [AuthController],
  providers: [
    AuthService,
    OAuthService,
    AccountLifecycleService,
    AuthRepository,
    AuthTokenService,
    { provide: AUTH_SESSION_ACCOUNT_LOOKUP, useExisting: AuthRepository },
  ],
})
export class AuthModule {}
