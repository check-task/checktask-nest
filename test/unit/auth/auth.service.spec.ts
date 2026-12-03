import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { compare, hash } from 'bcrypt';
import { DataSource } from 'typeorm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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

  it('DB 저장이 실패하면 업로드한 이미지를 정리하고 인증 상태를 유지한다', async () => {
    transaction.mockRejectedValueOnce(new Error('DB unavailable'));

    await expect(
      service.signup(dto, { buffer: Buffer.alloc(1), mimetype: 'image/png' }),
    ).rejects.toMatchObject({ errorCode: 'SIGNUP_FAILED' });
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
    const update = vi.fn(async (where: Partial<User>, changes: Partial<User>) => {
      if (where.passwordVersion !== user.passwordVersion) return { affected: 0 };
      Object.assign(user, changes);
      return { affected: 1 };
    });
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
        AuthService,
        { provide: ConfigService, useValue: { getOrThrow: () => 'test-secret' } },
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
    expect(attempts.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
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
