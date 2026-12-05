import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, MoreThanOrEqual, Repository } from 'typeorm';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from '../common/response/error/custom.error';
import { Member } from '../tasks/entities/member.entity';
import {
  CreateFolderDto,
  FolderDetailResponseDto,
  FolderResponseDto,
  UpdateFolderDto,
  UpdateFolderPriorityDto,
} from './folder.dto';
import { DEFAULT_FOLDER_TITLE, Folder } from './folder.entity';

// 사용자당 최대 폴더 수 (기본 폴더 포함)
const MAX_FOLDER_COUNT = 6;

@Injectable()
export class FolderService {
  constructor(
    @InjectRepository(Folder)
    private readonly folderRepository: Repository<Folder>,
    @InjectRepository(Member)
    private readonly memberRepository: Repository<Member>,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * 폴더 생성 (항상 맨 아래 순서로 추가)
   * @throws BadRequestError(MAX_FOLDER_LIMIT) - 폴더가 이미 최대 개수일 때
   * @throws BadRequestError(DUPLICATE_NAME) - 같은 이름의 폴더가 있을 때
   * @throws BadRequestError(DUPLICATE_COLOR) - 같은 색상의 폴더가 있을 때
   */
  async createFolder(
    userId: number,
    dto: CreateFolderDto,
  ): Promise<FolderResponseDto> {
    const [folderCount, isDuplicateName, isDuplicateColor, maxRank] =
      await Promise.all([
        this.folderRepository.countBy({ userId }),
        this.folderRepository.existsBy({
          userId,
          folderTitle: dto.folderTitle,
        }),
        this.folderRepository.existsBy({ userId, color: dto.color }),
        this.folderRepository.maximum('rank', { userId }),
      ]);

    if (folderCount >= MAX_FOLDER_COUNT) {
      throw new BadRequestError(
        'MAX_FOLDER_LIMIT',
        `폴더는 최대 ${MAX_FOLDER_COUNT}개까지만 생성할 수 있습니다.`,
      );
    }
    if (isDuplicateName) {
      throw new BadRequestError(
        'DUPLICATE_NAME',
        '이미 존재하는 폴더 이름입니다.',
      );
    }
    if (isDuplicateColor) {
      throw new BadRequestError(
        'DUPLICATE_COLOR',
        '이미 사용 중인 색상입니다. 다른 색상을 선택해주세요.',
      );
    }

    // 첫 폴더(기본 폴더)는 rank 0, 이후는 현재 최대 rank + 1
    const folder = await this.folderRepository.save(
      this.folderRepository.create({
        userId,
        folderTitle: dto.folderTitle,
        color: dto.color,
        rank: maxRank === null ? 0 : maxRank + 1,
      }),
    );
    return FolderResponseDto.from(folder);
  }

  /**
   * 폴더 이름·색상 수정
   * @throws NotFoundError(FOLDER_NOT_FOUND) - 폴더가 없을 때
   * @throws ForbiddenError(FORBIDDEN) - 다른 사용자의 폴더일 때
   * @throws BadRequestError(PROTECTED_FOLDER) - 기본 폴더일 때
   * @throws BadRequestError(DUPLICATE_NAME) - 바꿀 이름의 폴더가 이미 있을 때
   * @throws BadRequestError(DUPLICATE_COLOR) - 바꿀 색상의 폴더가 이미 있을 때
   */
  async updateFolder(
    userId: number,
    folderId: number,
    dto: UpdateFolderDto,
  ): Promise<FolderResponseDto> {
    const folder = await this.getOwnFolder(userId, folderId, '수정');

    // 실제로 바뀌는 값만 중복을 확인한다
    const isTitleChanged =
      dto.folderTitle !== undefined && dto.folderTitle !== folder.folderTitle;
    const isColorChanged =
      dto.color !== undefined && dto.color !== folder.color;

    const [isDuplicateName, isDuplicateColor] = await Promise.all([
      isTitleChanged &&
        this.folderRepository.existsBy({
          userId,
          folderTitle: dto.folderTitle,
        }),
      isColorChanged &&
        this.folderRepository.existsBy({ userId, color: dto.color }),
    ]);
    if (isDuplicateName) {
      throw new BadRequestError(
        'DUPLICATE_NAME',
        '이미 존재하는 폴더 이름입니다.',
      );
    }
    if (isDuplicateColor) {
      throw new BadRequestError(
        'DUPLICATE_COLOR',
        '이미 사용 중인 색상입니다.',
      );
    }

    const updatedFolder = await this.folderRepository.save(
      this.folderRepository.merge(folder, {
        ...(dto.folderTitle !== undefined && { folderTitle: dto.folderTitle }),
        ...(dto.color !== undefined && { color: dto.color }),
      }),
    );
    return FolderResponseDto.from(updatedFolder);
  }

  /**
   * 폴더 삭제
   * 과제가 남아 있으면 moveTasks가 true일 때만 기본 폴더로 옮긴 뒤 삭제한다.
   * @throws NotFoundError(FOLDER_NOT_FOUND) - 폴더가 없을 때
   * @throws ForbiddenError(FORBIDDEN) - 다른 사용자의 폴더일 때
   * @throws BadRequestError(PROTECTED_FOLDER) - 기본 폴더일 때
   * @throws BadRequestError(FOLDER_NOT_EMPTY) - 과제가 남아 있는데 moveTasks가 false일 때
   * @throws NotFoundError(DEFAULT_FOLDER_NOT_FOUND) - 과제를 옮길 기본 폴더가 없을 때
   */
  async deleteFolder(
    userId: number,
    folderId: number,
    moveTasks: boolean,
  ): Promise<void> {
    await this.getOwnFolder(userId, folderId, '삭제');

    // 완료된 과제도 포함해서 확인한다
    const hasTasks = await this.memberRepository.existsBy({ folderId });
    if (hasTasks && !moveTasks) {
      throw new BadRequestError(
        'FOLDER_NOT_EMPTY',
        '폴더 내부에 과제(완료된 과제 포함)가 존재하여 삭제할 수 없습니다.',
      );
    }

    const defaultFolder = hasTasks
      ? await this.folderRepository.findOneBy({
          userId,
          folderTitle: DEFAULT_FOLDER_TITLE,
        })
      : null;
    if (hasTasks && !defaultFolder) {
      throw new NotFoundError(
        'DEFAULT_FOLDER_NOT_FOUND',
        `'${DEFAULT_FOLDER_TITLE}' 기본 폴더를 찾을 수 없어 과제를 이동할 수 없습니다.`,
      );
    }

    // 과제 이동과 폴더 삭제는 함께 성공해야 한다
    await this.dataSource.transaction(async (manager) => {
      if (defaultFolder) {
        await manager.update(
          Member,
          { userId, folderId },
          { folderId: defaultFolder.id },
        );
      }
      await manager.delete(Folder, { id: folderId, userId });
    });
  }

  /**
   * 폴더 순서 일괄 변경 (기본 폴더와 다른 사용자의 폴더는 무시한다)
   */
  async updateFolderPriority(
    userId: number,
    dto: UpdateFolderPriorityDto,
  ): Promise<void> {
    if (dto.orderedFolders.length === 0) return;

    // 한 번의 UPDATE로 폴더별 rank를 바꾼다 (반복 UPDATE 방지)
    const cases = dto.orderedFolders
      .map((_, i) => `WHEN :folderId${i} THEN :rank${i}`)
      .join(' ');
    const parameters = Object.fromEntries(
      dto.orderedFolders.flatMap((folder, i) => [
        [`folderId${i}`, folder.folderId],
        [`rank${i}`, folder.rank],
      ]),
    );

    await this.folderRepository
      .createQueryBuilder()
      .update(Folder)
      .set({ rank: () => `CASE "folder_id" ${cases} ELSE "rank" END` })
      .where('"folder_id" IN (:...folderIds)', {
        folderIds: dto.orderedFolders.map((folder) => folder.folderId),
      })
      .andWhere('"user_id" = :userId', { userId })
      .andWhere('"folder_title" != :defaultTitle', {
        defaultTitle: DEFAULT_FOLDER_TITLE,
      })
      .setParameters(parameters)
      .execute();
  }

  /**
   * 폴더 상세 조회 (여러 폴더 가능). 폴더별로 마감 전 과제와 세부 과제를 함께 반환한다.
   * @throws NotFoundError(FOLDER_NOT_FOUND) - 내 폴더가 하나도 없을 때
   */
  async getFolderDetail(
    userId: number,
    folderIds: number[],
  ): Promise<FolderDetailResponseDto[]> {
    const now = new Date();
    const [folders, members] = await Promise.all([
      this.folderRepository.find({
        where: { id: In(folderIds), userId },
        order: { id: 'ASC' },
      }),
      // 과제·세부 과제를 한 번에 조회 (N+1 방지)
      this.memberRepository.find({
        where: {
          userId,
          folderId: In(folderIds),
          task: { deadline: MoreThanOrEqual(now) },
        },
        relations: { task: { subTasks: true } },
        order: { task: { deadline: 'ASC', subTasks: { id: 'ASC' } } },
      }),
    ]);

    if (folders.length === 0) {
      throw new NotFoundError(
        'FOLDER_NOT_FOUND',
        '해당 폴더를 찾을 수 없거나 접근 권한이 없습니다.',
      );
    }

    return folders.map((folder) =>
      FolderDetailResponseDto.from(
        folder,
        members
          .filter((member) => member.folderId === folder.id)
          .map((member) => member.task),
        now,
      ),
    );
  }

  /**
   * 과제를 넣을 폴더 ID를 구한다. (과제 생성·참여·수정에서 사용)
   * folderId가 없으면 "지정안함" 폴더, 있으면 본인 폴더인지 확인해 ID를 반환한다.
   * @throws NotFoundError(DEFAULT_FOLDER_NOT_FOUND) - 기본 폴더가 없을 때
   * @throws NotFoundError(FOLDER_NOT_FOUND) - 폴더가 없을 때
   * @throws ForbiddenError(FORBIDDEN_FOLDER) - 다른 사용자의 폴더일 때
   */
  async resolveFolderId(
    userId: number,
    folderId: number | null | undefined,
  ): Promise<number> {
    if (folderId === null || folderId === undefined) {
      const defaultFolder = await this.folderRepository.findOne({
        where: { userId, folderTitle: DEFAULT_FOLDER_TITLE },
        select: { id: true },
      });
      if (!defaultFolder) {
        throw new NotFoundError(
          'DEFAULT_FOLDER_NOT_FOUND',
          '기본 폴더가 존재하지 않습니다.',
        );
      }
      return defaultFolder.id;
    }

    const folder = await this.folderRepository.findOne({
      where: { id: folderId },
      select: { id: true, userId: true },
    });
    if (!folder) {
      throw new NotFoundError('FOLDER_NOT_FOUND', '폴더가 존재하지 않습니다.');
    }
    if (folder.userId !== userId) {
      throw new ForbiddenError('FORBIDDEN_FOLDER', '본인 폴더가 아닙니다.');
    }
    return folder.id;
  }

  /**
   * 내 폴더인지 확인하고 반환한다. 기본 폴더는 수정·삭제할 수 없다.
   * @param action 에러 문구에 쓸 동작
   */
  private async getOwnFolder(
    userId: number,
    folderId: number,
    action: '수정' | '삭제',
  ): Promise<Folder> {
    const folder = await this.folderRepository.findOneBy({ id: folderId });
    if (!folder) {
      throw new NotFoundError(
        'FOLDER_NOT_FOUND',
        '해당 폴더를 찾을 수 없습니다.',
      );
    }
    if (folder.userId !== userId) {
      throw new ForbiddenError('FORBIDDEN', `${action} 권한이 없습니다.`);
    }
    if (folder.folderTitle === DEFAULT_FOLDER_TITLE) {
      throw new BadRequestError(
        'PROTECTED_FOLDER',
        `'${DEFAULT_FOLDER_TITLE}' 폴더는 ${action}할 수 없습니다.`,
      );
    }
    return folder;
  }
}
