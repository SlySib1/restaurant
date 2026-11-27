require('dotenv').config({ path: ['.env.local', '.env'] });

const { PrismaClient } = require('@prisma/client');
const { deleteStorageKey } = require('../routes/photoStorage');

const prisma = new PrismaClient();

async function main() {
  const pending = await prisma.photoCleanup.findMany({ orderBy: { id: 'asc' } });
  let removed = 0;
  let failed = 0;

  for (const item of pending) {
    try {
      await deleteStorageKey(item.storageKey);
      await prisma.photoCleanup.delete({ where: { id: item.id } });
      removed += 1;
    } catch (error) {
      await prisma.photoCleanup.update({
        where: { id: item.id },
        data: { attempts: { increment: 1 }, lastError: error.message.slice(0, 1000) }
      });
      failed += 1;
      console.error(`Không thể dọn ${item.storageKey}:`, error);
    }
  }

  console.log(`Đã dọn ${removed} key; còn ${failed} key cần thử lại.`);
  if (failed) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error('Không thể chạy dọn kho ảnh:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
