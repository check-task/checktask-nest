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
  REFUND_SIGNUP_EMAIL,
  RESERVE_SIGNUP_EMAIL,
  VERIFY_SIGNUP_EMAIL,
} from './auth-email.script';
import { SigninUserDto, SignupDto } from './auth.dto';

const CODE_VALIDITY_SECONDS = 120; // 발급 후 인증에 사용할 수 있는 시간
const CODE_RETENTION_SECONDS = 600; // 미사용 코드를 만료 판정용으로 보관하는 최대 시간
const DAILY_SEND_LIMIT = 5;
const MAX_CODE_FAILURES = 5;
const VERIFIED_EMAIL_TTL_SECONDS = 600;
const PASSWORD_HASH_ROUNDS = 10;
const PASSWORD_VERIFICATION_TTL_SECONDS = 300;
const CONSUME_PASSWORD_VERIFICATION = `
local version = redis.call('GET', KEYS[1])
if not version then return nil end
redis.call('DEL', KEYS[1])
return version
`;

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
    if (Buffer.byteLength(dto.password) > 72) {
      throw new BadRequestError(
        'INVALID_INPUT',
        '비밀번호는 72바이트 이하여야 합니다.',
      );
    }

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
      [`signup_email_code:{${emailKey}}`, this.getVerifiedEmailKey(emailKey)],
      [
        this.getCodeDigest(emailKey, code),
        MAX_CODE_FAILURES,
        VERIFIED_EMAIL_TTL_SECONDS,
      ],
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

  private getVerifiedEmailKey(emailKey: string): string {
    return `signup_email_verified:{${emailKey}}`;
  }

  private getCodeDigest(emailKey: string, code: string): string {
    // Redis에는 원본 코드 대신 이메일 식별값과 코드를 묶어 계산한 HMAC을 저장한다.
    return createHmac('sha256', this.codeSecret)
      .update(`signup_email:${emailKey}:${code}`)
      .digest('hex');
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
    if (Buffer.byteLength(newPassword) > 72) {
      throw new BadRequestError(
        'INVALID_INPUT',
        '비밀번호는 72바이트 이하여야 합니다.',
      );
    }
    const version = await this.redisService.eval(
      CONSUME_PASSWORD_VERIFICATION,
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

    const passwordVersion = Number(version);
    const password = await hash(newPassword, PASSWORD_HASH_ROUNDS);
    const { affected } = await this.userRepository.update(
      { id: userId, provider: IsNull(), deletedAt: IsNull(), passwordVersion },
      { password, passwordVersion: passwordVersion + 1 },
    );
    if (affected !== 1) throw this.invalidPasswordVerification();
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
