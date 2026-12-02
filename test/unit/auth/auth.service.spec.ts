import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { compare } from 'bcrypt';
import { DataSource } from 'typeorm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../../../src/auth/auth.service';
import { AuthTokenService } from '../../../src/auth/auth-token.service';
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
        { provide: AuthTokenService, useValue: {} },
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
