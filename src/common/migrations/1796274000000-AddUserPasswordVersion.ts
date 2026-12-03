import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddUserPasswordVersion1796274000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE "User" ADD COLUMN "password_version" integer NOT NULL DEFAULT 0',
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "User" DROP COLUMN "password_version"');
  }
}
