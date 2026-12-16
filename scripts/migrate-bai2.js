require('dotenv').config({ path: ['.env.local', '.env'] });

/**
 * Bài 2 — thay đổi database THÊM MỚI (không xoá bảng/cột của bài khác).
 * Chạy: npm run migrate:bai2
 *
 * Lý do không dùng `prisma db push`: database dùng chung còn bảng/cột của các bài sau,
 * `db push` sẽ xoá chúng. Script này chỉ ADD COLUMN / CREATE TABLE IF NOT EXISTS.
 *
 * Cột MFA dùng lại các cột đã có trên bảng User của database dùng chung:
 *   mfaEnabled, totpSecret (tương ứng mfaSecret — luôn lưu dạng mã hoá AES-256-GCM),
 *   pendingTotpSecret (secret tạm trong bước thiết lập), lastTotpStep (chống dùng lại mã).
 */
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient({
  datasourceUrl: process.env.DIRECT_URL || process.env.DATABASE_URL
});

const statements = [
  // User: hồ sơ đầu bếp gắn với tài khoản (editor) + các cột MFA (idempotent).
  'ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "chefId" INTEGER',
  'ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "mfaEnabled" BOOLEAN NOT NULL DEFAULT false',
  'ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "totpSecret" TEXT',
  'ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "pendingTotpSecret" TEXT',
  'ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "lastTotpStep" BIGINT',
  // Role mặc định viewer; chuyển role legacy "customer" sang viewer.
  'ALTER TABLE "User" ALTER COLUMN "role" SET DEFAULT \'viewer\'',
  'UPDATE "User" SET "role" = \'viewer\' WHERE "role" = \'customer\'',
  // Dish: đầu bếp sở hữu (ABAC) + trạng thái draft/published. Món cũ mặc định published.
  'ALTER TABLE "Dish" ADD COLUMN IF NOT EXISTS "chefId" INTEGER',
  'ALTER TABLE "Dish" ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT \'published\'',
  'CREATE INDEX IF NOT EXISTS "User_chefId_idx" ON "User"("chefId")',
  'CREATE INDEX IF NOT EXISTS "Dish_chefId_idx" ON "Dish"("chefId")',
  // RecoveryCode: mã khôi phục dùng một lần, chỉ lưu hash.
  `CREATE TABLE IF NOT EXISTS "RecoveryCode" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RecoveryCode_pkey" PRIMARY KEY ("id")
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS "RecoveryCode_codeHash_key" ON "RecoveryCode"("codeHash")',
  'CREATE INDEX IF NOT EXISTS "RecoveryCode_userId_idx" ON "RecoveryCode"("userId")'
];

const constraints = [
  `DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'User_chefId_fkey') THEN
       ALTER TABLE "User" ADD CONSTRAINT "User_chefId_fkey"
         FOREIGN KEY ("chefId") REFERENCES "Chef"("id") ON DELETE SET NULL ON UPDATE CASCADE;
     END IF;
   END $$`,
  `DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Dish_chefId_fkey') THEN
       ALTER TABLE "Dish" ADD CONSTRAINT "Dish_chefId_fkey"
         FOREIGN KEY ("chefId") REFERENCES "Chef"("id") ON DELETE SET NULL ON UPDATE CASCADE;
     END IF;
   END $$`,
  `DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'RecoveryCode_userId_fkey') THEN
       ALTER TABLE "RecoveryCode" ADD CONSTRAINT "RecoveryCode_userId_fkey"
         FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
     END IF;
   END $$`
];

async function main() {
  for (const sql of [...statements, ...constraints]) {
    await prisma.$executeRawUnsafe(sql);
  }
  console.log('Đã áp dụng thay đổi database cho Bài 2 (chỉ thêm mới, không xoá dữ liệu).');
}

main()
  .catch((error) => {
    console.error('Không thể chạy migration Bài 2:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
