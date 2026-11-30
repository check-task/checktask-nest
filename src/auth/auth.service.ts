import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, createHmac, randomInt } from 'node:crypto';
import { Repository } from 'typeorm';
import { MailService } from '../common/mail/mail.service';
import { RedisService } from '../common/redis/redis.service';
import {
  BadRequestError,
  InternalServerError,
  TooManyRequestsError,
} from '../common/response/error/custom.error';
import { User } from '../users/entities/user.entity';
import { RESERVE_SIGNUP_EMAIL } from './auth-email.script';

const CODE_TTL_SECONDS = 120;
const DAILY_SEND_LIMIT = 5;

@Injectable()
export class AuthService {
  private readonly codeSecret: string;

  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly redisService: RedisService,
    private readonly mailService: MailService,
    config: ConfigService,
  ) {
    this.codeSecret = config.getOrThrow<string>('JWT_SECRET');
  }

  /**
   * 회원가입 이메일에 인증코드를 발송한다.
   * @throws BadRequestError 이미 가입했거나 재발송 대기 중인 이메일
   * @throws TooManyRequestsError 일일 발송 한도를 초과한 이메일
   * @throws InternalServerError 메일 발송 실패
   */
  async sendSignupEmail(email: string): Promise<void> {
    const enteredEmail = email.toLowerCase();
    const emailExists = await this.userRepository
      .createQueryBuilder('user')
      .withDeleted()
      .where('LOWER(user.email) = :email', { email: enteredEmail })
      .getExists();

    if (emailExists) {
      throw new BadRequestError('EMAIL_DUPLICATE', '이미 가입된 이메일입니다.');
    }

    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    await this.reserveSignupEmail(enteredEmail, code);

    // SMTP 응답이 실패해도 제약 사항 카운트 O - 카운트 올리고 전송함

    await this.mailService.send(
      email,
      '[채택] 회원가입 인증코드',
      `<p>회원가입 인증코드는 <strong>${code}</strong>입니다.</p><br/><p>발급 후 2분 안에 입력해 주세요.</p>`,
    );
  }

  // 발송 제약 확인과 인증코드 저장
  private async reserveSignupEmail(enteredEmail: string, code: string) {
    const emailKey = createHash('sha256').update(enteredEmail).digest('hex');
    const emailIdentifier = `{${emailKey}}`;
    const codeDigest = createHmac('sha256', this.codeSecret)
      .update(`signup_email:${emailKey}:${code}`)
      .digest('hex');

    const result = await this.redisService.eval(
      RESERVE_SIGNUP_EMAIL,
      [
        `signup_email_daily_count:${emailIdentifier}`,
        `signup_email_cooldown:${emailIdentifier}`,
        `signup_email_code:${emailIdentifier}`,
      ],
      [DAILY_SEND_LIMIT, CODE_TTL_SECONDS, codeDigest],
    );

    if (result === 'daily_limit') {
      throw new TooManyRequestsError(
        'EMAIL_DAILY_LIMIT_EXCEEDED',
        '하루 발송 한도를 초과했습니다. 다음 날 시도해 주세요.',
      );
    }

    if (result === 'cooldown') {
      throw new BadRequestError(
        'CODE_ALREADY_SENT',
        '이미 인증코드를 발송했습니다. 2분 후 다시 시도해 주세요.',
      );
    }

    if (result !== 'reserved') {
      throw new InternalServerError();
    }
  }
}
