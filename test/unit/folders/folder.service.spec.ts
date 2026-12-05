import { DataSource, Repository } from 'typeorm';
import { CustomError } from '../../../src/common/response/error/custom.error';
import { Folder } from '../../../src/folders/folder.entity';
import { FolderService } from '../../../src/folders/folder.service';
import { Member } from '../../../src/tasks/entities/member.entity';

const USER_ID = 1;

const createService = (findOne: ReturnType<typeof vi.fn>) =>
  new FolderService(
    { findOne } as unknown as Repository<Folder>,
    {} as Repository<Member>,
    {} as DataSource,
  );

describe('FolderService', () => {
  describe('resolveFolderId', () => {
    it('folderId가 없으면 "지정안함" 폴더 ID를 반환한다', async () => {
      const findOne = vi.fn().mockResolvedValue({ id: 7 });
      expect(await createService(findOne).resolveFolderId(USER_ID, null)).toBe(
        7,
      );
      expect(findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: USER_ID, folderTitle: '지정안함' },
        }),
      );
    });

    it('기본 폴더가 없으면 DEFAULT_FOLDER_NOT_FOUND', async () => {
      const service = createService(vi.fn().mockResolvedValue(null));
      await expect(
        service.resolveFolderId(USER_ID, undefined),
      ).rejects.toMatchObject({
        errorCode: 'DEFAULT_FOLDER_NOT_FOUND',
      } satisfies Partial<CustomError>);
    });

    it('본인 폴더면 그 ID를 반환한다', async () => {
      const findOne = vi.fn().mockResolvedValue({ id: 3, userId: USER_ID });
      expect(await createService(findOne).resolveFolderId(USER_ID, 3)).toBe(3);
      expect(findOne).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 3 } }),
      );
    });

    it('폴더가 없으면 FOLDER_NOT_FOUND', async () => {
      const service = createService(vi.fn().mockResolvedValue(null));
      await expect(service.resolveFolderId(USER_ID, 3)).rejects.toMatchObject({
        errorCode: 'FOLDER_NOT_FOUND',
      });
    });

    it('다른 사용자의 폴더면 FORBIDDEN_FOLDER', async () => {
      const service = createService(
        vi.fn().mockResolvedValue({ id: 3, userId: 2 }),
      );
      await expect(service.resolveFolderId(USER_ID, 3)).rejects.toMatchObject({
        errorCode: 'FORBIDDEN_FOLDER',
      });
    });
  });
});
