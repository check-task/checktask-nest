import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { compare, hash } from 'bcrypt';
import { createHash, createHmac, randomInt, randomUUID } from 'node:crypto';
import { DataSource, IsNull, Not, QueryFailedError, Repository } from 'typeorm';
import { MailService } from '../common/mail/mail.service';
import { RedisService } from '../common/redis/redis.service';
import { S3Service } from '../common/s3/s3.service';
import {
  BadRequestError,
  InternalServerError,
  TooManyRequestsError,
  UnauthorizedError,
} from '../common/response/error/custom.error';
import { toKstString } from '../common/utils/date.util';
import { DEFAULT_FOLDER_TITLE, Folder } from '../folders/folder.entity';
import { UserAgreement } from '../users/entities/user-agreement.entity';
import { UserAlarmSetting } from '../users/entities/user-alarm-setting.entity';
import { User } from '../users/entities/user.entity';
import {
  REFUND_EMAIL_CODE,
  RESERVE_EMAIL_CODE,
  VERIFY_EMAIL_CODE,
} from './auth-email.script';
import { SigninUserDto, SignupDto } from './auth.dto';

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
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly dataSource: DataSource,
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
   * @throws InternalServerError 회원가입 저장 실패
   */
  async signup(
    dto: SignupDto,
    profileImage?: { buffer: Buffer; mimetype: string },
  ): Promise<void> {
    const email = dto.email.toLowerCase();
    const verifiedKey = this.getVerifiedEmailKey(this.getEmailKey(email));
    if (!(await this.redisService.get(verifiedKey))) {
      throw new BadRequestError(
        'EMAIL_NOT_VERIFIED',
        '이메일 인증이 필요합니다.',
      );
    }
    if (await this.checkEmail(email)) {
      throw new BadRequestError('EMAIL_DUPLICATE', '이미 가입된 이메일입니다.');
    }
    this.assertPasswordByteLength(dto.password);

    const password = await hash(dto.password, PASSWORD_HASH_ROUNDS).catch(
      (error: unknown) => this.failSignup('회원가입 비밀번호 해싱 실패', error),
    );
    const profileImageKey = profileImage
      ? await this.s3Service
          .uploadProfileImage(profileImage.buffer, profileImage.mimetype)
          .catch((error: unknown) =>
            this.failSignup('회원가입 프로필 이미지 업로드 실패', error),
          )
      : null;
    const agreedDate = toKstString(new Date()).slice(0, 10);

    try {
      await this.dataSource.transaction(async (manager) => {
        const user = await manager.save(User, {
          email,
          password,
          nickname: dto.nickname,
          phoneNum: dto.phoneNum ?? '',
          profileImage: profileImageKey,
        });
        await manager.insert(Folder, {
          userId: user.id,
          folderTitle: DEFAULT_FOLDER_TITLE,
          color: '#818892',
        });
        await manager.insert(UserAlarmSetting, { userId: user.id });
        await manager.insert(UserAgreement, {
          userId: user.id,
          termsAgreedAt: agreedDate,
          isPush: true,
          pushUpdatedAt: agreedDate,
          isThirdParty: true,
          thirdPartyUpdatedAt: agreedDate,
          isMarketing: true,
          marketingUpdatedAt: agreedDate,
        });
      });
    } catch (error) {
      if (profileImageKey) {
        await this.s3Service
          .delete(profileImageKey)
          .catch((cleanupError: unknown) => {
            this.logger.error(
              '회원가입 실패 후 프로필 이미지 정리 실패',
              cleanupError,
            );
          });
      }
      if (error instanceof QueryFailedError) {
        const dbError = error.driverError as {
          code?: string;
          constraint?: string;
        };
        if (
          dbError.code === '23505' &&
          dbError.constraint === 'User_email_key'
        ) {
          throw new BadRequestError(
            'EMAIL_DUPLICATE',
            '이미 가입된 이메일입니다.',
          );
        }
      }
      this.failSignup('회원가입 DB 저장 실패', error);
    }

    await this.redisService.del(verifiedKey).catch((error: unknown) => {
      this.logger.error('회원가입 후 이메일 인증 상태 정리 실패', error);
    });
  }

  private failSignup(message: string, error: unknown): never {
    this.logger.error(
      message,
      error instanceof Error
        ? error.stack?.split('\n').slice(1).join('\n')
        : undefined,
    );
    throw new InternalServerError(
      'SIGNUP_FAILED',
      '회원가입 처리 중 오류가 발생했습니다.',
    );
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

  async sendPasswordResetEmail(email: string): Promise<void> {
    const account = await this.findPasswordResetAccount(email);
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

  async verifyEmail(email: string, code: string): Promise<void> {
    await this.verifyEmailCode(email, code, 'signup_email');
  }

  async verifyPasswordResetEmail(email: string, code: string): Promise<string> {
    const account = await this.findPasswordResetAccount(email);
    if (!account) throw this.expiredEmailCode();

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

  private async verifyEmailCode(
    email: string,
    code: string,
    purpose: EmailCodePurpose,
    context = '',
  ): Promise<void> {
    const emailKey = this.getEmailKey(email);
    const keys = [`${purpose}_code:{${emailKey}}`];
    if (purpose === 'signup_email') keys.push(this.getVerifiedEmailKey(emailKey));

    const result = await this.redisService.eval(VERIFY_EMAIL_CODE, keys, [
      this.getCodeDigest(purpose, emailKey, code, context),
      MAX_CODE_FAILURES,
      VERIFIED_EMAIL_TTL_SECONDS,
    ]);

    switch (result) {
      case 'verified':
        return;
      case 'expired':
        throw this.expiredEmailCode();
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

  private expiredEmailCode(): BadRequestError {
    return new BadRequestError(
      'CODE_EXPIRED',
      '코드가 만료되었습니다. 새 코드를 요청해 주세요.',
    );
  }

  private getEmailKey(email: string): string {
    return createHash('sha256').update(email.toLowerCase()).digest('hex');
  }

  private getVerifiedEmailKey(emailKey: string): string {
    return `signup_email_verified:{${emailKey}}`;
  }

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

  private async findPasswordResetAccount(
    email: string,
  ): Promise<PasswordResetAccount | null> {
    return this.userRepository
      .createQueryBuilder('user')
      .select(['user.id', 'user.email', 'user.passwordVersion'])
      .where('LOWER(user.email) = :email', { email: email.toLowerCase() })
      .andWhere('user.provider IS NULL')
      .andWhere('user.password IS NOT NULL')
      .getOne();
  }

  private passwordResetCodeContext(account: PasswordResetAccount): string {
    return `:${account.id}:${account.passwordVersion}`;
  }

  private passwordResetTokenKey(token: string): string {
    return `password_reset_token:${createHash('sha256').update(token).digest('hex')}`;
  }

  async confirmPasswordReset(token: string, newPassword: string): Promise<void> {
    this.assertPasswordByteLength(newPassword);
    const value = await this.redisService.eval(
      CONSUME_REDIS_VALUE,
      [this.passwordResetTokenKey(token)],
      [],
    );
    if (typeof value !== 'string') throw this.invalidPasswordResetToken();

    const account = JSON.parse(value) as PasswordResetAccount;
    if (await this.updatePassword(account, newPassword)) return;

    const isLocal = await this.userRepository.existsBy({
      id: account.id,
      provider: IsNull(),
      password: Not(IsNull()),
    });
    if (!isLocal) {
      throw new BadRequestError('USER_NOT_FOUND', '사용자를 찾을 수 없습니다.');
    }
    throw this.invalidPasswordResetToken();
  }

  private invalidPasswordResetToken(): BadRequestError {
    return new BadRequestError(
      'INVALID_TOKEN',
      '유효하지 않거나 만료된 비밀번호 재설정 토큰입니다.',
    );
  }


  async checkEmail(enteredEmail: string): Promise<boolean> {
    // 소프트 삭제된 행도 DB의 이메일 중복 제약에 포함된다.
    return this.userRepository
      .createQueryBuilder('user')
      .withDeleted()
      .where('LOWER(user.email) = :email', {
        email: enteredEmail.toLowerCase(),
      })
      .getExists();
  }

  /**
   * 자체 가입 계정의 비밀번호를 확인하고 응답에 필요한 사용자 정보만 반환한다.
   * @throws UnauthorizedError 계정 또는 비밀번호가 유효하지 않을 때
   */
  async verifyEmailCredentials(
    email: string,
    password: string,
  ): Promise<{ user: SigninUserDto; passwordVersion: number }> {
    const user = await this.userRepository
      .createQueryBuilder('user')
      .select([
        'user.id',
        'user.email',
        'user.nickname',
        'user.provider',
        'user.passwordVersion',
      ])
      .addSelect('user.password')
      .where('LOWER(user.email) = :email', { email: email.toLowerCase() })
      .getOne();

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
    };
  }

  async verifyCurrentPassword(
    userId: number,
    password: string,
  ): Promise<void> {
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
    const user = await this.userRepository
      .createQueryBuilder('user')
      .select(['user.id', 'user.provider', 'user.passwordVersion'])
      .addSelect('user.password')
      .where('user.id = :userId', { userId })
      .getOne();

    if (!user?.password || user.provider !== null) {
      throw new BadRequestError('NOT_LOCAL_USER', '자체 회원이 아닙니다.');
    }

    if (
      Buffer.byteLength(password) > 72 ||
      !(await compare(password, user.password))
    ) {
      throw new UnauthorizedError(
        'INVALID_CREDENTIALS',
        '현재 비밀번호가 올바르지 않습니다.',
      );
    }

    return user.passwordVersion;
  }

  async changePassword(
    userId: number,
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    this.assertPasswordByteLength(newPassword);
    const version = await this.redisService.eval(
      CONSUME_REDIS_VALUE,
      [this.passwordVerificationKey(userId, currentPassword)],
      [],
    );
    if (typeof version !== 'string') {
      const isLocal = await this.userRepository.existsBy({
        id: userId,
        provider: IsNull(),
        password: Not(IsNull()),
      });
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

  private assertPasswordByteLength(password: string): void {
    if (Buffer.byteLength(password) > 72) {
      throw new BadRequestError(
        'INVALID_INPUT',
        '비밀번호는 72바이트 이하여야 합니다.',
      );
    }
  }

  private async updatePassword(
    account: Pick<User, 'id' | 'passwordVersion'> & Partial<Pick<User, 'email'>>,
    newPassword: string,
  ): Promise<boolean> {
    const password = await hash(newPassword, PASSWORD_HASH_ROUNDS);
    const { affected } = await this.userRepository.update(
      {
        ...account,
        provider: IsNull(),
        deletedAt: IsNull(),
        password: Not(IsNull()),
      },
      { password, passwordVersion: account.passwordVersion + 1 },
    );
    return affected === 1;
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
