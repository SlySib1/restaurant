const prisma = require('./prisma');
const { loadActor } = require('./access');
const { verifyJwt, hasPermission, canManageOwnedResource } = require('./security');

function sendAuthError(res, status, code, message) {
  return res.status(status).json({ ok: false, error: { code, message } });
}

function canAccessApiMutation(actor, resource, method, item = null) {
  const config = {
    dishes: { permission: 'content:write', ownPermission: 'content:write:own' },
    chefs: { permission: 'content:write', ownPermission: 'content:write:own' },
    ingredients: { permission: 'content:write', ownPermission: 'content:write:own' },
    photos: { permission: 'photos:write', ownPermission: 'photos:write:own' }
  }[resource];
  if (!config) return false;
  const hasFullAccess = hasPermission(actor, config.permission);
  const hasOwnAccess = hasPermission(actor, config.ownPermission);
  if (!hasFullAccess && !hasOwnAccess) return false;
  if (method === 'DELETE' && ['chefs', 'ingredients'].includes(resource) && !hasFullAccess) {
    return false;
  }
  if (method !== 'POST' && item && !hasFullAccess &&
      !canManageOwnedResource(actor, item, config.ownPermission)) {
    return false;
  }
  return true;
}

async function authenticateBearer(req, res, { allowUnenrolledAdmin = false } = {}) {
  const authorization = req.get('Authorization') || '';
  const match = authorization.match(/^Bearer ([A-Za-z0-9._-]+)$/);
  if (!match) {
    sendAuthError(res, 401, 'AUTHENTICATION_REQUIRED', 'Vui lòng đăng nhập để tiếp tục.');
    return null;
  }

  let claims;
  try {
    claims = verifyJwt(match[1]);
  } catch (error) {
    if (error.code === 'AUTH_CONFIGURATION_ERROR') {
      sendAuthError(res, 503, 'AUTH_NOT_CONFIGURED', 'Máy chủ chưa cấu hình xác thực.');
      return null;
    }
    throw error;
  }
  if (!claims || claims.purpose) {
    sendAuthError(res, 401, 'INVALID_ACCESS_TOKEN', 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.');
    return null;
  }

  const actor = await loadActor(claims.sub);
  if (!actor || claims.ver !== actor.authVersion) {
    sendAuthError(res, 401, 'INVALID_ACCESS_TOKEN', 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.');
    return null;
  }
  if (!allowUnenrolledAdmin && actor.roles.includes('admin') &&
      (!actor.mfaEnabled || claims.mfa !== true)) {
    sendAuthError(res, 403, 'MFA_REQUIRED', 'Quản trị viên phải bật MFA trước khi thao tác.');
    return null;
  }
  req.auth = actor;
  req.authMfaVerified = claims.mfa === true;
  return actor;
}

function createApiSecurityMiddleware() {
  return async function apiSecurityMiddleware(req, res, next) {
    if (!['POST', 'PATCH', 'DELETE'].includes(req.method)) return next();

    const segments = req.path.split('/').filter(Boolean);
    const resource = segments[0];
    const config = {
      dishes: { model: 'dish' },
      chefs: { model: 'chef' },
      ingredients: { model: 'ingredient' },
      photos: { model: 'photo' }
    }[resource];
    if (!config) return next();

    try {
      const actor = await authenticateBearer(req, res);
      if (!actor) return;
      if (!canAccessApiMutation(actor, resource, req.method)) {
        return sendAuthError(res, 403, 'FORBIDDEN', 'Vai trò của bạn không được phép thực hiện thao tác này.');
      }

      let item;
      if (req.method !== 'POST' && segments[1] &&
          (resource === 'photos' || /^[1-9]\d*$/.test(segments[1]))) {
        const id = resource === 'photos' ? segments[1] : Number(segments[1]);
        item = await prisma[config.model].findUnique({
          where: { id },
          select: { createdById: true }
        });
      }
      if (!canAccessApiMutation(actor, resource, req.method, item)) {
        return sendAuthError(res, 403, 'RESOURCE_ACCESS_DENIED', 'Bạn chỉ được sửa hoặc xóa nội dung do mình tạo.');
      }

      return next();
    } catch (error) {
      return next(error);
    }
  };
}

module.exports = { createApiSecurityMiddleware, authenticateBearer, canAccessApiMutation };
