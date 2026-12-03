import type { EntityManager } from 'typeorm';
import { DEFAULT_FOLDER_TITLE, Folder } from '../folders/folder.entity';
import { UserAlarmSetting } from '../users/entities/user-alarm-setting.entity';

/** 가입 트랜잭션에서 사용자의 기본 폴더와 알림 설정을 생성한다. */
export async function createSignupDefaults(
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
