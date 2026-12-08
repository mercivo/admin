import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddProductSortOrder1794326500000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE `products` ADD `sort_order` int NULL');
  }

  async down(): Promise<void> {
    throw new Error('Forward-only migration');
  }
}
