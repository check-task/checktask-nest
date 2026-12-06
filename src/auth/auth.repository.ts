import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, type EntityManager, IsNull, Not, QueryFailedError, Repository } from 'typeorm';
import { DEFAULT_FOLDER_TITLE, Folder } from '../folders/folder.entity';
import { UserAlarmSetting } from '../users/entities/user-alarm-setting.entity';
import { UserAgreement } from '../users/entities/user-agreement.entity';
import { User } from '../users/entities/user.entity';

type AgreementValues = Partial<Omit<UserAgreement, 'id' | 'user' | 'userId'>>;
type SignupAccount = Pick<
  User,
  'email' | 'nickname' | 'phoneNum' | 'profileImage'
> &
  Partial<Pick<User, 'password' | 'provider' | 'providerId'>>;

type ProviderAccountKey = {
  provider: NonNullable<User['provider']>;
  providerId: string;
};

export class DuplicateAccountEmailError extends Error {}

@Injectable()
export class AuthRepository {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly dataSource: DataSource,
  ) {}

  async createAccount(
    account: SignupAccount,
    agreedDate?: string,
  ): Promise<User> {
    try {
      return await this.dataSource.transaction(async (manager) => {
        const user = await manager.save(User, account);
        await this.createSignupDefaults(manager, user.id);
        if (agreedDate) {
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
        }
        return user;
      });
    } catch (error) {
      if (this.uniqueViolationConstraint(error) === 'User_email_key') {
        throw new DuplicateAccountEmailError('이미 가입된 이메일입니다.', {
          cause: error,
        });
      }
      throw error;
    }
  }

  /** 소셜 계정 저장 경쟁이 발생하면 이미 생성된 동일 계정을 반환한다. */
  async createSocialAccount(
    account: SignupAccount & ProviderAccountKey,
  ): Promise<User> {
    const { provider, providerId, email } = account;
    const existing = await this.findAccountByEmail(email);
    if (existing) {
      if (existing.provider === provider && existing.providerId === providerId)
        return existing;
      throw new DuplicateAccountEmailError('이미 가입된 이메일입니다.');
    }

    try {
      return await this.createAccount(account);
    } catch (error) {
      if (
        !(error instanceof DuplicateAccountEmailError) &&
        this.uniqueViolationConstraint(error) === null
      ) {
        throw error;
      }
      const concurrent = await this.findProviderAccount({
        provider,
        providerId,
      });
      if (concurrent) return concurrent;
      throw error;
    }
  }

  private uniqueViolationConstraint(error: unknown): string | null {
    if (!(error instanceof QueryFailedError)) return null;
    const driver = error.driverError as { code?: string; constraint?: string };
    return driver.code === '23505' ? (driver.constraint ?? '') : null;
  }

  private async createSignupDefaults(
    manager: EntityManager,
    userId: number,
  ): Promise<void> {
    await manager.insert(Folder, {
      userId,
      folderTitle: DEFAULT_FOLDER_TITLE,
      color: '#818892',
    });
    await manager.insert(UserAlarmSetting, { userId });
  }

  findPasswordResetAccount(email: string) {
    return this.users
      .createQueryBuilder('user')
      .select(['user.id', 'user.email', 'user.passwordVersion'])
      .where('LOWER(user.email) = :email', { email: email.toLowerCase() })
      .andWhere('user.provider IS NULL')
      .andWhere('user.password IS NOT NULL')
      .getOne();
  }

  findSigninAccount(email: string) {
    return this.users
      .createQueryBuilder('user')
      .withDeleted()
      .select([
        'user.id',
        'user.email',
        'user.nickname',
        'user.provider',
        'user.deletedAt',
        'user.passwordVersion',
      ])
      .addSelect('user.password')
      .where('LOWER(user.email) = :email', { email: email.toLowerCase() })
      .getOne();
  }

  findPasswordAccount(userId: number) {
    return this.users
      .createQueryBuilder('user')
      .select(['user.id', 'user.provider', 'user.passwordVersion'])
      .addSelect('user.password')
      .where('user.id = :userId', { userId })
      .getOne();
  }

  localAccountExists(id: number) {
    return this.users.existsBy({
      id,
      provider: IsNull(),
      password: Not(IsNull()),
    });
  }

  emailExists(email: string) {
    return this.users
      .createQueryBuilder('user')
      .withDeleted()
      .where('LOWER(user.email) = :email', { email: email.toLowerCase() })
      .getExists();
  }

  private findAccountByEmail(email: string) {
    return this.users
      .createQueryBuilder('user')
      .withDeleted()
      .where('LOWER(user.email) = :email', { email })
      .getOne();
  }

  findProviderAccount(where: ProviderAccountKey) {
    return this.users.findOne({ where, withDeleted: true });
  }

  async updatePassword(
    account: Pick<User, 'id' | 'passwordVersion'> &
      Partial<Pick<User, 'email'>>,
    password: string,
  ): Promise<boolean> {
    const { affected } = await this.users.update(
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

  hasActivePasswordVersion(id: number, passwordVersion: number) {
    return this.users.existsBy({ id, passwordVersion });
  }

  hasAgreement(userId: number) {
    return this.dataSource.getRepository(UserAgreement).existsBy({ userId });
  }

  saveSocialAgreement(
    userId: number,
    agreement: AgreementValues,
  ): Promise<'saved' | 'missing' | 'local'> {
    return this.dataSource.transaction(async (manager) => {
      const user = await manager.findOne(User, {
        where: { id: userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!user) return 'missing';
      if (!user.provider) return 'local';
      await manager
        .createQueryBuilder()
        .insert()
        .into(UserAgreement)
        .values({ userId, ...agreement })
        .orIgnore()
        .execute();
      return 'saved';
    });
  }
}
