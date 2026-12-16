/**
 * Bài 2: phân quyền RBAC + ABAC dùng chung cho SSR (/admin) và API (/api).
 *
 * RBAC (theo role lấy từ database):
 *   viewer: chỉ đọc.
 *   editor: đọc, tạo, sửa; KHÔNG xoá.
 *   admin : đọc, tạo, sửa, xoá.
 *
 * ABAC (thuộc tính của món ăn, đọc từ database):
 *   - Editor chỉ được sửa món có dish.chefId trùng user.chefId VÀ dish.status = 'draft'.
 *   - Admin sửa được mọi món (kể cả món của đầu bếp khác / đã published).
 *   - Món do Editor tạo luôn nhận chefId từ tài khoản và status = 'draft'.
 *   - Chỉ Admin được đổi status và chefId (chủ sở hữu) của món.
 */

const ROLE_LABELS = {
  viewer: 'Người xem',
  editor: 'Biên tập viên',
  admin: 'Quản trị viên'
};

const PANEL_ROLES = new Set(['viewer', 'editor', 'admin']);

const PERMISSIONS = {
  viewer: { read: true, create: false, update: false, delete: false },
  editor: { read: true, create: true, update: true, delete: false },
  admin: { read: true, create: true, update: true, delete: true }
};

const DISH_STATUSES = ['draft', 'published'];

function isPanelRole(role) {
  return PANEL_ROLES.has(role);
}

function canRole(role, action) {
  return Boolean(PERMISSIONS[role] && PERMISSIONS[role][action]);
}

// Editor chỉ tạo được món khi tài khoản đã gắn hồ sơ đầu bếp (chefId).
function canCreateDish(user) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.role === 'editor') return Boolean(user.chefId);
  return false;
}

// Quyết định ABAC cho thao tác sửa món. Luôn gọi với dish đọc từ database.
function canEditDish(user, dish) {
  if (!user || !dish) return false;
  if (!canRole(user.role, 'update')) return false;
  if (user.role === 'admin') return true;
  if (user.role !== 'editor') return false;
  if (!user.chefId || dish.chefId === null || dish.chefId === undefined) return false;
  return Number(dish.chefId) === Number(user.chefId) && dish.status === 'draft';
}

// Lý do cụ thể khi bị từ chối (dùng cho thông báo 403 và tài liệu).
function dishEditDeniedReason(user, dish) {
  if (!user) return 'Bạn chưa đăng nhập.';
  if (!canRole(user.role, 'update')) {
    return 'Tài khoản chỉ có quyền xem (viewer) nên không được sửa món ăn.';
  }
  if (user.role === 'editor') {
    if (!user.chefId) {
      return 'Tài khoản biên tập viên chưa được gán hồ sơ đầu bếp (chefId) nên không thể sửa món ăn.';
    }
    if (!dish || dish.chefId === null || dish.chefId === undefined || Number(dish.chefId) !== Number(user.chefId)) {
      return 'Biên tập viên chỉ được sửa món ăn thuộc đầu bếp của chính mình (chefId của món không trùng chefId của tài khoản).';
    }
    if (dish.status !== 'draft') {
      return 'Biên tập viên chỉ được sửa món ăn ở trạng thái draft; món đã published chỉ quản trị viên mới được sửa.';
    }
  }
  return 'Bạn không có quyền thực hiện thao tác này.';
}

function permissionDeniedMessage(role, action) {
  if (role === 'viewer') {
    return 'Tài khoản chỉ có quyền xem (viewer) nên không được thêm, sửa hoặc xoá dữ liệu.';
  }
  if (role === 'editor' && action === 'delete') {
    return 'Biên tập viên (editor) không được xoá dữ liệu; chỉ quản trị viên (admin) mới được xoá.';
  }
  return 'Tài khoản của bạn không đủ quyền cho thao tác này.';
}

module.exports = {
  ROLE_LABELS,
  PANEL_ROLES,
  PERMISSIONS,
  DISH_STATUSES,
  isPanelRole,
  canRole,
  canCreateDish,
  canEditDish,
  dishEditDeniedReason,
  permissionDeniedMessage
};
