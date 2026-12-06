import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { compare, hash } from 'bcrypt';
import { createHash, createHmac, randomInt, randomUUID } from 'node:crypto';
import { MailService } from '../common/mail/mail.service';
import { RedisService } from '../common/redis/redis.service';
import { S3Service } from '../common/s3/s3.service';
import { BadRequestError, InternalServerError, TooManyRequestsError, UnauthorizedError } from '../common/response/error/custom.error';
import { toKstString } from '../common/utils/date.util';
import type { User } from '../users/entities/user.entity';
import { REFUND_EMAIL_CODE, RESERVE_EMAIL_CODE, VERIFY_EMAIL_CODE } from './auth-email.script';
import { SigninUserDto, SignupDto } from './auth.dto';

import { AuthRepository, DuplicateAccountEmailError } from './auth.repository';

const CODE_VALIDITY_SECONDS = 120; // 발급 후 인증에 사용할 수 있는 시간
const CODE_RETENTION_SECONDS = 600; // 미사용 코드를 만료 판정용으로 보관하는 최대 시간
const DAILY_SEND_LIMIT = 5;
const MAX_CODE_FAILURES = 5;
const VERIFIED_EMAIL_TTL_SECONDS = 600;
const PASSWORD_RESET_TTL_SECONDS = 600;
const PASSWORD_HASH_ROUNDS = 10;
const PASSWORD_VERIFICATION_TTL_SECONDS = 300;
const CONSUME_REDIS_VALUE = `
local value = redis.call('GET', KEYS[1])
if not value then return nil end
redis.call('DEL', KEYS[1])
return value
`;

type EmailCodePurpose = 'signup_email' | 'password_reset_email';
type PasswordResetAccount = Pick<User, 'id' | 'email' | 'passwordVersion'>;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly codeSecret: string;

  constructor(
    private readonly authRepository: AuthRepository,
    private readonly redisService: RedisService,
    private readonly mailService: MailService,
    private readonly s3Service: S3Service,
    config: ConfigService,
  ) {
    this.codeSecret = config.getOrThrow<string>('JWT_SECRET');
  }

  /**
   * 이메일 인증을 완료한 사용자의 계정과 기본 설정을 생성한다.
   * @throws BadRequestError 이메일 인증 미완료, 중복 이메일 또는 잘못된 입력
   * @throws InternalServerError 비밀번호 해싱, 이미지 업로드 또는 계정 저장 실패
   */
  async signup(
    dto: SignupDto,
    profileImage?: { buffer: Buffer; mimetype: string },
  ): Promise<void> {
    const email = dto.email.toLowerCase();
    const verifiedKey = this.getVerifiedEmailKey(this.getEmailKey(email));
    if (!(await this.redisService.get(verifiedKey))) {
      throw new BadRequestError('EMAIL_NOT_VERIFIED', '이메일 인증이 필요합니다.');
    }
    if (await this.checkEmail(email)) {
      throw new BadRequestError('EMAIL_DUPLICATE', '이미 가입된 이메일입니다.');
    }
    let profileImageKey: string | null = null;
    try {
      const password = await hash(dto.password, PASSWORD_HASH_ROUNDS);
      if (profileImage) {
        profileImageKey = await this.s3Service.uploadProfileImage(profileImage.buffer, profileImage.mimetype);
      }
      const agreedDate = toKstString(new Date()).slice(0, 10);
      await this.authRepository.createAccount(
        { email, password, nickname: dto.nickname, phoneNum: dto.phoneNum ?? '', profileImage: profileImageKey },
        agreedDate,
      );
    } catch (error) {
      if (profileImageKey) {
        // 이미지 정리 실패가 가입 오류를 덮어쓰지 않도록 한다.
        await this.s3Service.delete(profileImageKey).catch(() => undefined);
      }
      if (error instanceof DuplicateAccountEmailError) {
        throw new BadRequestError('EMAIL_DUPLICATE', '이미 가입된 이메일입니다.');
      }
      throw new InternalServerError('SIGNUP_FAILED', '회원가입 처리에 실패했습니다.');
    }

    // 저장이 끝난 뒤 삭제에 실패한 인증 키는 Redis 만료에 맡긴다.
    await this.redisService.del(verifiedKey).catch(() => undefined);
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
    if (await this.checkEmail(enteredEmail)) {
      throw new BadRequestError('EMAIL_DUPLICATE', '이미 가입된 이메일입니다.');
    }

    await this.sendEmailCode(email, 'signup_email', '회원가입');
  }

  /**
   * 자체 가입 계정에만 비밀번호 재설정 인증코드를 발송한다.
   * @throws InternalServerError SMTP 발송 실패
   */
  async sendPasswordResetEmail(email: string): Promise<void> {
    const account = await this.authRepository.findPasswordResetAccount(email);
    if (!account) return;

    await this.sendEmailCode(
      account.email,
      'password_reset_email',
      '비밀번호 재설정',
      this.passwordResetCodeContext(account),
    );
  }

  private async sendEmailCode(
    email: string,
    purpose: EmailCodePurpose,
    title: string,
    context = '',
  ): Promise<void> {
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const emailKey = this.getEmailKey(email);
    const emailIdentifier = `{${emailKey}}`;
    const dailyCountKey = `${purpose}_daily_count:${emailIdentifier}`;
    const reservationKey = `${purpose}_reservation:${emailIdentifier}:${randomUUID()}`;
    const result = await this.redisService.eval(
      RESERVE_EMAIL_CODE,
      [
        dailyCountKey,
        `${purpose}_cooldown:${emailIdentifier}`,
        `${purpose}_code:${emailIdentifier}`,
        reservationKey,
      ],
      [
        DAILY_SEND_LIMIT,
        CODE_VALIDITY_SECONDS,
        this.getCodeDigest(purpose, emailKey, code, context),
        CODE_RETENTION_SECONDS,
      ],
    );

    if (result === 'cooldown' || result === 'daily_limit') {
      if (purpose === 'password_reset_email') return;
      if (result === 'daily_limit') {
        throw new TooManyRequestsError(
          'EMAIL_DAILY_LIMIT_EXCEEDED',
          '하루 발송 한도를 초과했습니다. 다음 날 시도해 주세요.',
        );
      }
      throw new BadRequestError(
        'CODE_ALREADY_SENT',
        '이미 인증코드를 발송했습니다. 2분 후 다시 시도해 주세요.',
      );
    }
    if (result !== 'reserved') throw new InternalServerError();

    try {
      await this.mailService.send(
        email,
        `[채택] ${title} 인증코드`,
        `<p>${title} 인증코드는 <strong>${code}</strong>입니다.</p><br/><p>발급 후 2분 안에 입력해 주세요.</p>`,
      );
    } catch (error) {
      // 횟수 복구에 실패해도 원래 SMTP 오류를 반환한다.
      await this.redisService
        .eval(REFUND_EMAIL_CODE, [dailyCountKey, reservationKey], [])
        .catch((refundError: unknown) => {
          this.logger.error('이메일 발송 횟수 복구 실패', refundError);
        });
      throw error;
    }
  }

  /**
   * 회원가입 인증코드를 검증하고 이메일 인증 상태를 저장한다.
   * @throws BadRequestError 인증코드 불일치, 만료 또는 시도 횟수 초과
   */
  async verifyEmail(email: string, code: string): Promise<void> {
    await this.verifyEmailCode(email, code, 'signup_email');
  }

  /**
   * 비밀번호 찾기 인증코드를 검증하고 일회용 재설정 토큰을 발급한다.
   * @throws BadRequestError 인증코드가 유효하지 않거나 계정을 찾을 수 없음
   */
  async verifyPasswordResetEmail(email: string, code: string): Promise<string> {
    const account = await this.authRepository.findPasswordResetAccount(email);
    if (!account) throw new BadRequestError( 'CODE_EXPIRED', '코드가 만료되었습니다. 새 코드를 요청해 주세요.' );

    await this.verifyEmailCode(
      email,
      code,
      'password_reset_email',
      this.passwordResetCodeContext(account),
    );

    const token = randomUUID();
    await this.redisService.set(
      this.passwordResetTokenKey(token),
      JSON.stringify({
        id: account.id,
        email: account.email,
        passwordVersion: account.passwordVersion,
      }),
      PASSWORD_RESET_TTL_SECONDS,
    );
    return token;
  }

  /**
   * 회원가입과 비밀번호 재설정에서 공통으로 인증코드를 검증하고 소비한다.
   * @throws BadRequestError 인증코드 만료, 불일치 또는 입력 횟수 초과
   */
  private async verifyEmailCode(
    email: string,
    code: string,
    purpose: EmailCodePurpose,
    context = '',
  ): Promise<void> {
    const emailKey = this.getEmailKey(email);
    const keys = [`${purpose}_code:{${emailKey}}`];
    if (purpose === 'signup_email')
      keys.push(this.getVerifiedEmailKey(emailKey));

    const result = await this.redisService.eval(VERIFY_EMAIL_CODE, keys, [
      this.getCodeDigest(purpose, emailKey, code, context),
      MAX_CODE_FAILURES,
      VERIFIED_EMAIL_TTL_SECONDS,
    ]);

    switch (result) {
      case 'verified':
        return;
      case 'expired':
        throw new BadRequestError('CODE_EXPIRED', '코드가 만료되었습니다. 새 코드를 요청해 주세요.');
      case 'invalid':
        throw new BadRequestError('INVALID_CODE', '입력한 코드가 일치하지 않습니다. 다시 시도해 주세요.');
      case 'attempts_exhausted':
        throw new BadRequestError(
          'INVALID_CODE',
          '인증코드 입력에 5회 실패했습니다. 새 코드를 요청해 주세요.',
        );
      default:
        throw new InternalServerError();
    }
  }

  // 코드 발송과 검증에서 사용할 이메일 식별자를 생성한다.
  private getEmailKey(email: string): string {
    return createHash('sha256').update(email.toLowerCase()).digest('hex');
  }

  // 이메일 인증 완료 시 기록하고 회원가입 완료 시 소비하는 Redis 키다.
  private getVerifiedEmailKey(emailKey: string): string {
    return `signup_email_verified:{${emailKey}}`;
  }

  // 코드 발송 시 저장할 값과 검증 시 비교할 값을 같은 방식으로 계산한다.
  private getCodeDigest(
    purpose: EmailCodePurpose,
    emailKey: string,
    code: string,
    context: string,
  ): string {
    return createHmac('sha256', this.codeSecret)
      .update(`${purpose}:${emailKey}:${code}${context}`)
      .digest('hex');
  }

  // 재설정 코드를 발송·검증할 때 같은 계정과 비밀번호 버전에 묶는다.
  private passwordResetCodeContext(account: PasswordResetAccount): string {
    return `:${account.id}:${account.passwordVersion}`;
  }

  // 재설정 토큰 발급과 소비에서 공유하는 Redis 키를 생성한다.
  private passwordResetTokenKey(token: string): string {
    return `password_reset_token:${createHash('sha256').update(token).digest('hex')}`;
  }

  /**
   * 일회용 재설정 토큰을 소비하고 계정의 비밀번호를 갱신한다.
   * @throws BadRequestError 재설정 토큰, 계정 또는 새 비밀번호가 유효하지 않음
   */
  async confirmPasswordReset(
    token: string,
    newPassword: string,
  ): Promise<void> {
    const value = await this.redisService.eval(
      CONSUME_REDIS_VALUE,
      [this.passwordResetTokenKey(token)],
      [],
    );
    if (typeof value !== 'string') throw new BadRequestError('INVALID_TOKEN', '유효하지 않거나 만료된 비밀번호 재설정 토큰입니다.')

    const account = JSON.parse(value) as PasswordResetAccount;
    if (await this.updatePassword(account, newPassword)) return;

    const isLocal = await this.authRepository.localAccountExists(account.id);
    if (!isLocal) {
      throw new BadRequestError('USER_NOT_FOUND', '사용자를 찾을 수 없습니다.');
    }
    throw new BadRequestError('INVALID_TOKEN', '유효하지 않거나 만료된 비밀번호 재설정 토큰입니다.')
  }

  //삭제 여부와 관계없이 이미 사용 중인 이메일인지 조회한다.
  checkEmail(email: string): Promise<boolean> {
    return this.authRepository.emailExists(email);
  }

  /**
   * 자체 가입 계정의 비밀번호를 확인하고 응답에 필요한 사용자 정보만 반환한다.
   * @throws UnauthorizedError 계정 또는 비밀번호가 유효하지 않을 때
   */
  async verifyEmailCredentials(
    email: string,
    password: string,
  ): Promise<{ user: SigninUserDto; passwordVersion: number; deletedAt: Date | null }> {
    const user = await this.authRepository.findSigninAccount(email);

    if (
      !user?.password ||
      user.provider !== null ||
      !(await compare(password, user.password))
    ) {
      throw new UnauthorizedError(
        'INVALID_CREDENTIALS',
        '이메일 또는 비밀번호가 올바르지 않습니다.',
      );
    }

    return {
      user: { id: user.id, email: user.email, nickname: user.nickname },
      passwordVersion: user.passwordVersion,
      deletedAt: user.deletedAt,
    };
  }

  /**
   * 현재 비밀번호를 검증하고 비밀번호 변경에 사용할 확인 상태를 저장한다.
   * @throws BadRequestError 자체 가입 계정이 아님
   * @throws UnauthorizedError 현재 비밀번호 불일치
   */
  async verifyCurrentPassword(userId: number, password: string): Promise<void> {
    const passwordVersion = await this.getVerifiedPasswordVersion(
      userId,
      password,
    );
    await this.redisService.set(
      this.passwordVerificationKey(userId, password),
      String(passwordVersion),
      PASSWORD_VERIFICATION_TTL_SECONDS,
    );
  }

  private async getVerifiedPasswordVersion(
    userId: number,
    password: string,
  ): Promise<number> {
    const user = await this.authRepository.findPasswordAccount(userId);

    if (!user?.password || user.provider !== null) {
      throw new BadRequestError('NOT_LOCAL_USER', '자체 회원이 아닙니다.');
    }

    if (!(await compare(password, user.password))) {
      throw new UnauthorizedError(
        'INVALID_CREDENTIALS',
        '현재 비밀번호가 올바르지 않습니다.',
      );
    }

    return user.passwordVersion;
  }

  /**
   * 비밀번호 확인 상태를 소비하고 비밀번호 버전이 일치하는 계정만 갱신한다.
   * @throws BadRequestError 자체 가입 계정이 아니거나 새 비밀번호가 유효하지 않음
   * @throws UnauthorizedError 비밀번호 확인 상태가 유효하지 않음
   */
  async changePassword(
    userId: number,
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    const version = await this.redisService.eval(
      CONSUME_REDIS_VALUE,
      [this.passwordVerificationKey(userId, currentPassword)],
      [],
    );
    if (typeof version !== 'string') {
      const isLocal = await this.authRepository.localAccountExists(userId);
      if (!isLocal) {
        throw new BadRequestError('NOT_LOCAL_USER', '자체 회원이 아닙니다.');
      }
      throw this.invalidPasswordVerification();
    }

    const updated = await this.updatePassword(
      { id: userId, passwordVersion: Number(version) },
      newPassword,
    );
    if (!updated) throw this.invalidPasswordVerification();
  }

  private async updatePassword(
    account: Pick<User, 'id' | 'passwordVersion'> &
      Partial<Pick<User, 'email'>>,
    newPassword: string,
  ): Promise<boolean> {
    const password = await hash(newPassword, PASSWORD_HASH_ROUNDS);
    return this.authRepository.updatePassword(account, password);
  }

  private passwordVerificationKey(userId: number, password: string): string {
    const digest = createHmac('sha256', this.codeSecret)
      .update(`password_verification:${userId}:${password}`)
      .digest('hex');
    return `password_verification:${digest}`;
  }

  private invalidPasswordVerification(): UnauthorizedError {
    return new UnauthorizedError(
      'INVALID_CREDENTIALS',
      '현재 비밀번호가 올바르지 않거나 확인이 만료되었습니다. 다시 확인해 주세요.',
    );
  }
}
