const prisma = require('./prisma');

const rolePermissions = {
  admin: ['content:write', 'content:write:own', 'photos:write', 'photos:write:own'],
  editor: ['content:write:own', 'photos:write:own'],
  viewer: []
};

async function ensureAccessControl() {
  await prisma.$transaction(async (tx) => {
    const permissions = new Map();
    for (const code of [...new Set(Object.values(rolePermissions).flat())]) {
      const permission = await tx.permission.upsert({
        where: { code },
        create: { code },
        update: {}
      });
      permissions.set(code, permission.id);
    }

    for (const [name, codes] of Object.entries(rolePermissions)) {
      const role = await tx.role.upsert({ where: { name }, create: { name }, update: {} });
      if (codes.length) {
        await tx.rolePermission.createMany({
          data: codes.map((code) => ({ roleId: role.id, permissionId: permissions.get(code) })),
          skipDuplicates: true
        });
      }
    }
  });
}

async function loadActor(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      roles: {
        include: {
          role: {
            include: { permissions: { include: { permission: true } } }
          }
        }
      }
    }
  });
  if (!user || !user.isActive) return null;
  const roles = user.roles.map(({ role }) => role.name);
  const permissions = [...new Set(user.roles.flatMap(({ role }) =>
    role.permissions.map(({ permission }) => permission.code)
  ))];
  return {
    id: user.id,
    email: user.email,
    roles,
    permissions,
    mfaEnabled: user.mfaEnabled,
    authVersion: user.authVersion
  };
}

module.exports = { rolePermissions, ensureAccessControl, loadActor };
