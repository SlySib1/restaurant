require('dotenv').config({ path: ['.env.local', '.env'] });

/**
 * Bài 2 — gán role và hồ sơ đầu bếp cho tài khoản (chạy ở server, không qua form).
 *
 * Cách dùng:
 *   npm run set:role -- email@example.com viewer
 *   npm run set:role -- email@example.com editor 3     # chefId = 3 (phải tồn tại trong bảng Chef)
 *   npm run set:role -- email@example.com admin
 *   npm run set:role -- email@example.com editor none  # bỏ gán chefId
 */
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function main() {
  const email = String(process.argv[2] || '').trim().toLowerCase();
  const role = String(process.argv[3] || '').trim().toLowerCase();
  const chefArg = process.argv[4];

  if (!email || !['viewer', 'editor', 'admin'].includes(role)) {
    console.error('Cách dùng: npm run set:role -- email@example.com <viewer|editor|admin> [chefId]');
    process.exitCode = 1;
    return;
  }

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) {
    console.error(`Không tìm thấy tài khoản "${email}". Hãy đăng ký và kích hoạt tài khoản trước.`);
    process.exitCode = 1;
    return;
  }

  const data = { role };

  if (chefArg !== undefined) {
    if (chefArg === 'none' || chefArg === '') {
      data.chefId = null;
    } else if (!/^[1-9]\d*$/.test(chefArg)) {
      console.error('chefId phải là số nguyên dương hoặc "none".');
      process.exitCode = 1;
      return;
    } else {
      const chefId = Number(chefArg);
      const chef = await prisma.chef.findUnique({ where: { id: chefId } });
      if (!chef) {
        console.error(`Không tìm thấy đầu bếp có id = ${chefId}.`);
        process.exitCode = 1;
        return;
      }
      data.chefId = chefId;
    }
  }

  if (role === 'editor' && chefArg === undefined && !user.chefId) {
    console.warn('Lưu ý: editor chưa có chefId sẽ không tạo/sửa được món nào. Gán bằng: npm run set:role -- ' + email + ' editor <chefId>');
  }

  const updated = await prisma.user.update({
    where: { email },
    data,
    select: { email: true, role: true, chefId: true }
  });

  // Quyền luôn đọc lại từ database ở mỗi request nên có hiệu lực ngay ở lần gọi kế tiếp.
  console.log(`Đã cập nhật ${updated.email}: role=${updated.role}, chefId=${updated.chefId === null ? 'null' : updated.chefId}.`);
}

main()
  .catch((error) => {
    console.error('Không thể cập nhật role:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
