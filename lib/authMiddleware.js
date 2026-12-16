const { prisma } = require('./prisma');
const { ensureCsrfToken, verifyCsrfToken } = require('./security');
const authz = require('./authz');

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function isSameOrigin(req) {
  const origin = req.get('origin');
  if (!origin) return true; // Form POST từ trình duyệt cũ không gửi Origin nhưng vẫn có CSRF token.
  try {
    return new URL(origin).host === req.get('host');
  } catch (error) {
    return false;
  }
}

// Cung cấp token CSRF cho view dưới dạng lazy getter.
//
// Chỉ trang nào thực sự render biểu mẫu mới đọc tới token, nhờ vậy các request
// không cần phiên (ảnh tĩnh, favicon, trang 404...) không tạo phiên mới và không
// ghi đè cookie đăng nhập đang dùng.
function ensureCsrf(req, res, next) {
  Object.defineProperty(res.locals, 'csrfToken', {
    configurable: true,
    enumerable: true,
    get() {
      return ensureCsrfToken(req);
    }
  });
  next();
}

function rejectIfInvalidCsrf(req, res, next) {
  if (!isSameOrigin(req)) {
    return res.status(403).render('auth/message', {
      title: 'Yêu cầu bị từ chối',
      heading: 'Yêu cầu không hợp lệ',
      message: 'Yêu cầu gửi từ một nguồn khác không được chấp nhận. Vui lòng tải lại trang và thử lại.',
      tone: 'error',
      links: [{ href: '/dishes', label: 'Về trang thực đơn' }]
    });
  }

  if (!verifyCsrfToken(req)) {
    return res.status(403).render('auth/message', {
      title: 'Phiên đã hết hạn',
      heading: 'Phiên làm việc đã hết hạn',
      message: 'Vì lý do an toàn, vui lòng tải lại trang và gửi lại biểu mẫu.',
      tone: 'error',
      links: [{ href: '/dishes', label: 'Về trang thực đơn' }]
    });
  }

  return next();
}

// Chặn mọi request làm thay đổi dữ liệu nếu thiếu token hoặc khác origin.
function csrfProtect(req, res, next) {
  if (!STATE_CHANGING_METHODS.has(req.method)) return next();
  // Với multipart/form-data, body chỉ có sau khi multer xử lý nên các route đó
  // dùng csrfProtectAfterUpload ngay sau middleware upload.
  if (req.is('multipart/form-data')) return next();
  return rejectIfInvalidCsrf(req, res, next);
}

function csrfProtectAfterUpload(req, res, next) {
  return rejectIfInvalidCsrf(req, res, next);
}

// Flash message ngắn hạn, lưu trong phiên và chỉ hiển thị một lần.
function flash(req, type, text) {
  if (!req.session) return;
  req.session.flash = { type, text };
}

function exposeFlash(req, res, next) {
  const message = req.session ? req.session.flash : null;
  if (req.session) delete req.session.flash;
  res.locals.flash = message || null;
  next();
}

// Nạp người dùng hiện tại từ phiên (cookie httpOnly) để view/nav sử dụng.
// Lưu ý: phiên đang chờ MFA (req.session.pendingMfa) KHÔNG có userId nên req.user = null.
async function attachCurrentUser(req, res, next) {
  res.locals.currentUser = null;
  req.user = null;
  if (!req.session || !req.session.userId) return next();

  try {
    const user = await prisma.user.findUnique({
      where: { id: req.session.userId },
      select: { id: true, name: true, email: true, role: true, chefId: true, emailVerifiedAt: true, avatarUrl: true, mfaEnabled: true }
    });

    if (!user) {
      delete req.session.userId;
      return next();
    }

    req.user = user;
    res.locals.currentUser = user;
    return next();
  } catch (error) {
    return next(error);
  }
}

function requireAuth(req, res, next) {
  if (req.user) return next();
  flash(req, 'error', 'Vui lòng đăng nhập để tiếp tục.');
  return res.redirect(303, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
}

function requireGuest(req, res, next) {
  if (!req.user) return next();
  return res.redirect(303, '/dishes');
}

// Trang 403 thống nhất cho khu vực SSR: dữ liệu không bị thay đổi.
function forbiddenPage(res, message) {
  return res.status(403).render('auth/message', {
    title: 'Không có quyền truy cập',
    heading: 'Bạn không có quyền thực hiện thao tác này',
    message: message || 'Tài khoản của bạn không đủ quyền cho thao tác này. Dữ liệu không bị thay đổi.',
    tone: 'error',
    links: [
      { href: '/dishes', label: 'Về trang thực đơn' },
      { href: '/auth/login', label: 'Đăng nhập tài khoản khác', variant: 'secondary' }
    ]
  });
}

// /admin/*: yêu cầu đăng nhập đầy đủ (phiên chờ MFA không có req.user) và role
// thuộc {viewer, editor, admin}. Không còn cơ chế tự nâng quyền admin.
function requirePanelAuth(req, res, next) {
  if (!req.user) {
    flash(req, 'error', 'Vui lòng đăng nhập để vào khu vực quản trị.');
    return res.redirect(303, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
  }
  if (!authz.isPanelRole(req.user.role)) {
    return forbiddenPage(
      res,
      'Chỉ tài khoản có role viewer, editor hoặc admin mới được vào khu vực quản trị.'
    );
  }
  return next();
}

// Middleware RBAC cho từng hành động (create/update/delete) của router SSR.
// Luôn chạy sau requirePanelAuth. Chặn trước khi upload file hay ghi database.
function requirePanelPermission(action) {
  return (req, res, next) => {
    if (!req.user) {
      flash(req, 'error', 'Vui lòng đăng nhập để tiếp tục.');
      return res.redirect(303, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
    }
    if (!authz.isPanelRole(req.user.role) || !authz.canRole(req.user.role, action)) {
      return forbiddenPage(res, authz.permissionDeniedMessage(req.user.role, action));
    }
    return next();
  };
}

module.exports = {
  ensureCsrf,
  csrfProtect,
  csrfProtectAfterUpload,
  flash,
  exposeFlash,
  attachCurrentUser,
  requireAuth,
  requireGuest,
  forbiddenPage,
  requirePanelAuth,
  requirePanelPermission,
  isSameOrigin
};
