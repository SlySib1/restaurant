// CORS cho API: chỉ chấp nhận origin cụ thể (cấu hình APP_ORIGIN/APP_BASE_URL
// hoặc cùng origin với máy chủ hiện tại), không bao giờ dùng "*".
// Header được phép: Authorization và Content-Type.

function configuredOrigins() {
  const origins = [];
  for (const key of ['APP_ORIGIN', 'APP_BASE_URL']) {
    const value = String(process.env[key] || '').trim();
    if (!value) continue;
    try {
      origins.push(new URL(value).origin);
    } catch (error) {
      // Bỏ qua giá trị cấu hình không hợp lệ.
    }
  }
  return origins;
}

function isAllowedOrigin(origin, req) {
  if (!origin) return false;
  let normalized;
  try {
    normalized = new URL(origin).origin;
  } catch (error) {
    return false;
  }
  if (configuredOrigins().includes(normalized)) return true;
  if (req && req.get('host')) {
    return normalized === `${req.protocol}://${req.get('host')}`;
  }
  return false;
}

const ALLOWED_METHODS = 'GET, POST, PATCH, DELETE, OPTIONS';
const ALLOWED_HEADERS = 'Authorization, Content-Type';

function apiCors(req, res, next) {
  const origin = req.get('origin');
  res.set('Vary', 'Origin');
  res.set('Access-Control-Allow-Methods', ALLOWED_METHODS);
  res.set('Access-Control-Allow-Headers', ALLOWED_HEADERS);
  res.set('Access-Control-Max-Age', '600');

  if (origin && isAllowedOrigin(origin, req)) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Access-Control-Allow-Credentials', 'true');
  }

  if (req.method === 'OPTIONS') {
    if (origin && !isAllowedOrigin(origin, req)) {
      return res.status(403).json({
        ok: false,
        error: 'CORS_ORIGIN_NOT_ALLOWED',
        message: 'Nguồn gửi yêu cầu không nằm trong danh sách được phép.'
      });
    }
    return res.status(204).end();
  }

  return next();
}

module.exports = { apiCors, isAllowedOrigin, configuredOrigins };
