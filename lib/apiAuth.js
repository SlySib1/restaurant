const { prisma } = require('./prisma');
const { verifyAccessToken } = require('./jwt');
const { fail } = require('./apiHelpers');

// Xác thực API bằng Bearer JWT:
// - Verify chữ ký HS256 + exp (jsonwebtoken); token chờ MFA (purpose = 'mfa') bị từ chối.
// - Đọc lại user từ database; role và chefId luôn lấy từ database, không tin payload/body.
// - Từ chối token của tài khoản chưa kích hoạt hoặc có tokenVersion cũ
//   (mọi JWT cấp trước khi đổi/đặt lại mật khẩu đều thành 401).

const API_USER_SELECT = {
  id: true,
  name: true,
  email: true,
  role: true,
  chefId: true,
  emailVerifiedAt: true,
  tokenVersion: true
};

function unauthorized(res) {
  return fail(res, 401, 'UNAUTHORIZED', 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn. Vui lòng đăng nhập lại.');
}

function readBearerToken(req) {
  const header = req.get('authorization');
  if (!header) return { present: false, token: null };
  const match = /^Bearer\s+([A-Za-z0-9._~+/-]+=*)$/i.exec(header.trim());
  return { present: true, token: match ? match[1] : null };
}

async function resolveApiUser(req) {
  const { present, token } = readBearerToken(req);
  if (!present) return { user: null, invalid: false };
  if (!token) return { user: null, invalid: true };

  let payload;
  try {
    payload = verifyAccessToken(token);
  } catch (error) {
    return { user: null, invalid: true };
  }
  if (!payload || typeof payload.sub !== 'string') return { user: null, invalid: true };

  const user = await prisma.user.findUnique({ where: { id: payload.sub }, select: API_USER_SELECT });
  if (!user || !user.emailVerifiedAt) return { user: null, invalid: true };
  if ((Number(user.tokenVersion) || 0) !== Number(payload.tv)) return { user: null, invalid: true };

  return { user, invalid: false };
}

// Bắt buộc có Bearer token hợp lệ; thiếu token cũng trả 401.
function requireApiAuth(req, res, next) {
  resolveApiUser(req)
    .then(({ user }) => {
      if (!user) return unauthorized(res);
      req.apiUser = user;
      return next();
    })
    .catch(next);
}

// Endpoint công khai: không có Authorization thì cho qua; có nhưng sai/hết hạn thì 401.
function optionalApiAuth(req, res, next) {
  resolveApiUser(req)
    .then(({ user, invalid }) => {
      if (invalid) return unauthorized(res);
      req.apiUser = user;
      return next();
    })
    .catch(next);
}

module.exports = { requireApiAuth, optionalApiAuth, API_USER_SELECT };
