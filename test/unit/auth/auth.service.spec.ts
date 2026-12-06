import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { compare, hash } from 'bcrypt';
import { DataSource, QueryFailedError } from 'typeorm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RESERVE_EMAIL_CODE, VERIFY_EMAIL_CODE } from '../../../src/auth/auth-email.script';
import { AuthRepository } from '../../../src/auth/auth.repository';
import { AuthService } from '../../../src/auth/auth.service';
import { MailService } from '../../../src/common/mail/mail.service';
import { RedisService } from '../../../src/common/redis/redis.service';
import { S3Service } from '../../../src/common/s3/s3.service';
import { Folder } from '../../../src/folders/folder.entity';
import { UserAgreement } from '../../../src/users/entities/user-agreement.entity';
import { UserAlarmSetting } from '../../../src/users/entities/user-alarm-setting.entity';
import { User } from '../../../src/users/entities/user.entity';

describe('AuthService.signup', () => {
  const dto = {
    email: 'Signup@example.com',
    password: 'example-password!',
    nickname: '테스트 사용자',
  };
  const manager = {
    save: vi.fn().mockResolvedValue({ id: 42 }),
    insert: vi.fn().mockResolvedValue(undefined),
  };
  const transaction = vi.fn(
    async (run: (value: typeof manager) => Promise<void>) => run(manager),
  );
  const redis = {
    get: vi.fn().mockResolvedValue('1'),
    del: vi.fn().mockResolvedValue(undefined),
  };
  const s3 = {
    uploadProfileImage: vi.fn().mockResolvedValue('profile/example'),
    delete: vi.fn().mockResolvedValue(undefined),
  };
  let service: AuthService;

  beforeEach(async () => {
    vi.clearAllMocks();
    const module = await Test.createTestingModule({
      providers: [
        AuthRepository,
        AuthService,
        {
          provide: ConfigService,
          useValue: { getOrThrow: () => 'test-secret' },
        },
        { provide: RedisService, useValue: redis },
        { provide: MailService, useValue: {} },
        { provide: S3Service, useValue: s3 },
        { provide: DataSource, useValue: { transaction } },
        { provide: getRepositoryToken(User), useValue: {} },
      ],
    }).compile();
    service = module.get(AuthService);
    vi.spyOn(service, 'checkEmail').mockResolvedValue(false);
  });

  it('인증이 완료되지 않았으면 계정을 생성하지 않는다', async () => {
    redis.get.mockResolvedValueOnce(null);

    await expect(service.signup(dto)).rejects.toMatchObject({
      errorCode: 'EMAIL_NOT_VERIFIED',
    });
    expect(transaction).not.toHaveBeenCalled();
  });

  it('기본 설정까지 저장하고 가입에 사용한 인증 상태를 삭제한다', async () => {
    await service.signup(dto);

    expect(manager.save).toHaveBeenCalledWith(
      User,
      expect.objectContaining({ email: 'signup@example.com', phoneNum: '' }),
    );
    const savedPassword = manager.save.mock.calls[0][1].password as string;
    await expect(compare(dto.password, savedPassword)).resolves.toBe(true);
    expect(manager.insert.mock.calls.map(([entity]) => entity)).toEqual([
      Folder,
      UserAlarmSetting,
      UserAgreement,
    ]);
    expect(redis.del).toHaveBeenCalledWith(redis.get.mock.calls[0][0]);
  });

  it('가입 경쟁으로 이메일 제약에 걸리면 기존 중복 응답을 반환한다', async () => {
    const driverError = Object.assign(new Error('duplicate email'), {
      code: '23505',
      constraint: 'User_email_key',
    });
    transaction.mockRejectedValueOnce(new QueryFailedError('INSERT', [], driverError));

    await expect(service.signup(dto)).rejects.toMatchObject({
      errorCode: 'EMAIL_DUPLICATE',
    });
    expect(redis.del).not.toHaveBeenCalled();
  });

  it('DB 저장이 실패하면 업로드한 이미지를 정리하고 인증 상태를 유지한다', async () => {
    transaction.mockRejectedValueOnce(new Error('DB unavailable'));

    await expect(
      service.signup(dto, { buffer: Buffer.alloc(1), mimetype: 'image/png' }),
    ).rejects.toMatchObject({ statusCode: 500, errorCode: 'SIGNUP_FAILED' });
    expect(s3.delete).toHaveBeenCalledWith('profile/example');
    expect(redis.del).not.toHaveBeenCalled();
  });
});

describe('AuthService.changePassword', () => {
  it('확인 상태를 해당 계정에서 한 번만 사용하고 이전 비밀번호 버전의 상태를 거부한다', async () => {
    const currentPassword = 'OldPass!23';
    const newPassword = 'NewPass!23';
    const user = {
      id: 42,
      provider: null,
      password: await hash(currentPassword, 4),
      passwordVersion: 0,
    };
    const query = {
      select: vi.fn().mockReturnThis(),
      addSelect: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      getOne: async () => ({ ...user }),
    };
    const update = vi.fn(
      async (where: Partial<User>, changes: Partial<User>) => {
        if (where.passwordVersion !== user.passwordVersion)
          return { affected: 0 };
        Object.assign(user, changes);
        return { affected: 1 };
      },
    );
    const verifications = new Map<string, string>();
    const redis = {
      set: vi.fn(async (key: string, version: string) => {
        verifications.set(key, version);
      }),
      eval: vi.fn(async (_script: string, [key]: string[]) => {
        const version = verifications.get(key) ?? null;
        verifications.delete(key);
        return version;
      }),
    };
    const module = await Test.createTestingModule({
      providers: [
        AuthRepository,
        AuthService,
        {
          provide: ConfigService,
          useValue: { getOrThrow: () => 'test-secret' },
        },
        { provide: RedisService, useValue: redis },
        { provide: MailService, useValue: {} },
        { provide: S3Service, useValue: {} },
        { provide: DataSource, useValue: {} },
        {
          provide: getRepositoryToken(User),
          useValue: {
            createQueryBuilder: () => query,
            existsBy: vi.fn().mockResolvedValue(true),
            update,
          },
        },
      ],
    }).compile();
    const service = module.get(AuthService);
    const invalidVerification = { errorCode: 'INVALID_CREDENTIALS' };
    await expect(
      service.changePassword(user.id, currentPassword, newPassword),
    ).rejects.toMatchObject(invalidVerification);
    await expect(
      service.verifyCurrentPassword(user.id, currentPassword),
    ).resolves.toBeUndefined();
    expect(redis.set).toHaveBeenCalledWith(expect.any(String), '0', 300);

    await expect(
      service.changePassword(43, currentPassword, newPassword),
    ).rejects.toMatchObject(invalidVerification);
    await expect(
      service.changePassword(user.id, 'WrongPass!23', newPassword),
    ).rejects.toMatchObject(invalidVerification);

    const attempts = await Promise.allSettled([
      service.changePassword(user.id, currentPassword, newPassword),
      service.changePassword(user.id, currentPassword, newPassword),
    ]);
    expect(
      attempts.filter(({ status }) => status === 'fulfilled'),
    ).toHaveLength(1);
    expect(update).toHaveBeenCalledTimes(1);
    expect(user.passwordVersion).toBe(1);
    await expect(compare(newPassword, user.password)).resolves.toBe(true);

    await service.verifyCurrentPassword(user.id, newPassword);
    user.passwordVersion = 2;
    await expect(
      service.changePassword(user.id, newPassword, 'AnotherPass!23'),
    ).rejects.toMatchObject(invalidVerification);
    expect(user.passwordVersion).toBe(2);
  });
});

describe('AuthService password reset', () => {
  it('계정과 비밀번호 버전에 연결된 코드로만 일회용 재설정 토큰을 발급한다', async () => {
    const email = 'User@example.com';
    const account = { id: 42, email, passwordVersion: 3 };
    const query = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      andWhere: vi.fn().mockReturnThis(),
      getOne: vi.fn().mockResolvedValue(account),
    };
    const values = new Map<string, string>();
    const redis = {
      set: vi.fn(async (key: string, value: string) => {
        values.set(key, value);
      }),
      eval: vi.fn(
        async (script: string, keys: string[], args: (string | number)[]) => {
          if (script === RESERVE_EMAIL_CODE) {
            values.set(keys[2], String(args[2]));
            return 'reserved';
          }
          const value = values.get(keys[0]);
          if (script === VERIFY_EMAIL_CODE) {
            if (!value) return 'expired';
            if (value !== args[0]) return 'invalid';
          }
          values.delete(keys[0]);
          return script === VERIFY_EMAIL_CODE ? 'verified' : (value ?? null);
        },
      ),
    };
    const send = vi.fn(
      async (_email: string, _subject: string, _html: string) => {},
    );
    const update = vi.fn(
      async (_where: Partial<User>, _changes: Partial<User>) => ({
        affected: 1,
      }),
    );
    const module = await Test.createTestingModule({
      providers: [
        AuthRepository,
        AuthService,
        {
          provide: ConfigService,
          useValue: { getOrThrow: () => 'test-secret' },
        },
        { provide: RedisService, useValue: redis },
        { provide: MailService, useValue: { send } },
        { provide: S3Service, useValue: {} },
        { provide: DataSource, useValue: {} },
        {
          provide: getRepositoryToken(User),
          useValue: { createQueryBuilder: () => query, update },
        },
      ],
    }).compile();
    const service = module.get(AuthService);

    query.getOne.mockResolvedValueOnce(null);
    await service.sendPasswordResetEmail('missing@example.com');
    expect(send).not.toHaveBeenCalled();

    await service.sendPasswordResetEmail(email.toLowerCase());
    expect(send).toHaveBeenCalledWith(
      email,
      '[채택] 비밀번호 재설정 인증코드',
      expect.any(String),
    );
    const code = /<strong>(\d{6})<\/strong>/.exec(send.mock.calls[0][2])![1];
    await expect(service.verifyEmail(email, code)).rejects.toMatchObject({
      errorCode: 'CODE_EXPIRED',
    });
    query.getOne.mockResolvedValueOnce({ ...account, passwordVersion: 4 });
    await expect(
      service.verifyPasswordResetEmail(email, code),
    ).rejects.toMatchObject({ errorCode: 'INVALID_CODE' });

    const resetToken = await service.verifyPasswordResetEmail(
      email.toUpperCase(),
      code,
    );
    expect(redis.set).toHaveBeenCalledWith(
      expect.stringMatching(/^password_reset_token:[a-f0-9]{64}$/),
      JSON.stringify(account),
      600,
    );
    await expect(
      service.verifyPasswordResetEmail(email, code),
    ).rejects.toMatchObject({ errorCode: 'CODE_EXPIRED' });
    await service.confirmPasswordReset(resetToken, 'NewPass!23');
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining(account),
      expect.objectContaining({ passwordVersion: 4 }),
    );
    await expect(
      compare('NewPass!23', update.mock.calls[0][1].password!),
    ).resolves.toBe(true);
    await expect(
      service.confirmPasswordReset(resetToken, 'AnotherPass!23'),
    ).rejects.toMatchObject({ errorCode: 'INVALID_TOKEN' });
    expect(update).toHaveBeenCalledTimes(1);
  });
});
