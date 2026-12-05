import { Repository } from 'typeorm';
import { AlarmService } from '../../../src/alarms/alarm.service';
import { CustomError } from '../../../src/common/response/error/custom.error';
import { S3Service } from '../../../src/common/s3/s3.service';
import { Folder } from '../../../src/folders/folder.entity';
import { UserAlarmSetting } from '../../../src/users/entities/user-alarm-setting.entity';
import { User } from '../../../src/users/entities/user.entity';
import { UserService } from '../../../src/users/user.service';

const createService = (userRepository: Record<string, unknown>) =>
  new UserService(
    userRepository as unknown as Repository<User>,
    {} as Repository<UserAlarmSetting>,
    {} as Repository<Folder>,
    {} as AlarmService,
    {} as S3Service,
  );

describe('UserService', () => {
  describe('assertUserExists', () => {
    it('사용자가 있으면 통과한다', async () => {
      const exists = vi.fn().mockResolvedValue(true);
      await expect(
        createService({ exists }).assertUserExists(1),
      ).resolves.toBeUndefined();
      expect(exists).toHaveBeenCalledWith({ where: { id: 1 } });
    });

    it('사용자가 없으면 USER_NOT_FOUND', async () => {
      const service = createService({
        exists: vi.fn().mockResolvedValue(false),
      });
      await expect(service.assertUserExists(1)).rejects.toMatchObject({
        errorCode: 'USER_NOT_FOUND',
      } satisfies Partial<CustomError>);
    });
  });
});
