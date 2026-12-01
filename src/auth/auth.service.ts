import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, createHmac, randomInt, randomUUID } from 'node:crypto';
import { Repository } from 'typeorm';
import { MailService } from '../common/mail/mail.service';
import { RedisService } from '../common/redis/redis.service';
import { BadRequestError, InternalServerError, TooManyRequestsError } from '../common/response/error/custom.error';
import { User } from '../users/entities/user.entity';
import { REFUND_SIGNUP_EMAIL, RESERVE_SIGNUP_EMAIL, VERIFY_SIGNUP_EMAIL } from './auth-email.script';

const CODE_VALIDITY_SECONDS = 120; // 발급 후 인증에 사용할 수 있는 시간
const CODE_RETENTION_SECONDS = 600; // 미사용 코드를 만료 판정용으로 보관하는 최대 시간
const DAILY_SEND_LIMIT = 5;
const MAX_CODE_FAILURES = 5;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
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
    // 이메일 대소문자를 바꿔도 같은 계정과 같은 발송 한도로 처리한다.
    const enteredEmail = email.toLowerCase();
    // 소프트 삭제된 행도 DB의 이메일 중복 제약에 포함된다.
    const emailExists = await this.userRepository
      .createQueryBuilder('user')
      .withDeleted()
      .where('LOWER(user.email) = :email', { email: enteredEmail })
      .getExists();

    if (emailExists) {
      throw new BadRequestError('EMAIL_DUPLICATE', '이미 가입된 이메일입니다.');
    }

    // 6자리 인증코드 랜덤 생성
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const emailKey = this.getEmailKey(enteredEmail);
    const dailyCountKey = `signup_email_daily_count:{${emailKey}}`;
    const reservationKey = `signup_email_reservation:{${emailKey}}:${randomUUID()}`;
    await this.reserveSignupEmail(
      emailKey,
      code,
      dailyCountKey,
      reservationKey,
    );

    try {
      await this.mailService.send(
        email,
        '[채택] 회원가입 인증코드',
        `<p>회원가입 인증코드는 <strong>${code}</strong>입니다.</p><br/><p>발급 후 2분 안에 입력해 주세요.</p>`,
      );
    } catch (error) {
      // 횟수 복구에 실패해도 원래 SMTP 오류를 반환한다.
      await this.redisService
        .eval(REFUND_SIGNUP_EMAIL, [dailyCountKey, reservationKey], [])
        .catch((refundError: unknown) => {
          this.logger.error('이메일 발송 횟수 복구 실패', refundError);
        });
      throw error;
    }
  }

  private async reserveSignupEmail(
    emailKey: string,
    code: string,
    dailyCountKey: string,
    reservationKey: string,
  ) {
    const emailIdentifier = `{${emailKey}}`;
    const codeDigest = this.getCodeDigest(emailKey, code);

    // Lua는 2분 쿨다운과 일일 한도를 확인한 뒤, 통과한 요청의 횟수와 코드만 저장한다.
    // 두 번째 배열은 Lua의 KEYS, 세 번째 배열은 ARGV에 순서대로 전달된다.
    const result = await this.redisService.eval(
      RESERVE_SIGNUP_EMAIL,
      [
        dailyCountKey,
        `signup_email_cooldown:${emailIdentifier}`,
        `signup_email_code:${emailIdentifier}`,
        reservationKey,
      ],
      [
        DAILY_SEND_LIMIT,
        CODE_VALIDITY_SECONDS,
        codeDigest,
        CODE_RETENTION_SECONDS,
      ],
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

  /**
   * 인증코드를 검증한다.
   * @throws BadRequestError 코드가 유효하지 않음
   * @throws InternalServerError 인증코드 검증 처리 중 서버 오류
   */
  async verifyEmail(email: string, code: string): Promise<void> {
    const emailKey = this.getEmailKey(email);
    // 발송 때와 같은 키와 HMAC을 사용한다. Lua가 만료 확인부터 비교까지 처리하고,
    // 성공 또는 오입력 5회에 도달하면 같은 실행 안에서 코드를 삭제한다.
    const result = await this.redisService.eval(
      VERIFY_SIGNUP_EMAIL,
      [`signup_email_code:{${emailKey}}`],
      [this.getCodeDigest(emailKey, code), MAX_CODE_FAILURES],
    );

    switch (result) {
      case 'verified':
        return;
      case 'expired':
        throw new BadRequestError(
          'CODE_EXPIRED',
          '코드가 만료되었습니다. 새 코드를 요청해 주세요.',
        );
      case 'invalid':
        throw new BadRequestError(
          'INVALID_CODE',
          '입력한 코드가 일치하지 않습니다. 다시 시도해 주세요.',
        );
      case 'attempts_exhausted':
        throw new BadRequestError(
          'INVALID_CODE',
          '인증코드 입력에 5회 실패했습니다. 새 코드를 요청해 주세요.',
        );
      default:
        throw new InternalServerError();
    }
  }

  private getEmailKey(email: string): string {
    // 발송과 검증에서 같은 이메일을 동일한 Redis 키 식별값으로 변환한다.
    return createHash('sha256').update(email.toLowerCase()).digest('hex');
  }

  private getCodeDigest(emailKey: string, code: string): string {
    // Redis에는 원본 코드 대신 이메일 식별값과 코드를 묶어 계산한 HMAC을 저장한다.
    return createHmac('sha256', this.codeSecret)
      .update(`signup_email:${emailKey}:${code}`)
      .digest('hex');
  }

  async IsEmail(enteredEmail: string): Promise<boolean> {
    // 소프트 삭제된 행도 DB의 이메일 중복 제약에 포함된다.
    return this.userRepository
      .createQueryBuilder('user')
      .withDeleted()
      .where('LOWER(user.email) = :email', { email: enteredEmail.toLowerCase() })
      .getExists();
  }
}
