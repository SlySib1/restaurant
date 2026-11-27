const express = require('express');
const rateLimit = require('express-rate-limit');
const prisma = require('../auth/prisma');
const { AuthError } = require('../auth/errors');
const { ensureAccessControl, loadActor } = require('../auth/access');
const { authenticateBearer } = require('../auth/api-middleware');
const { sendAccountLink } = require('../auth/email');
const {
  normalizeEmail,
  randomToken,
  hashToken,
  hashPassword,
  verifyPassword,
  signJwt,
  verifyJwt,
  encryptSecret,
  decryptSecret,
  generateTotpSecret,
  matchingTotpStep,
  totpUri
} = require('../auth/security');

const router = express.Router();
const passwordMinimum = 12;
const passwordMaximum = 128;
const authRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 12,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => res.status(429).json({
    ok: false,
    error: { code: 'RATE_LIMITED', message: 'Thử lại sau ít phút.' }
  })
});

router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  res.set('Pragma', 'no-cache');
  next();
});
router.use(authRateLimit);

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function sendData(res, data, status = 200) {
  return res.status(status).json({ ok: true, data });
}

function readEmail(value) {
  const email = normalizeEmail(value);
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new AuthError(400, 'VALIDATION_FAILED', 'Nhập địa chỉ email hợp lệ.', {
      email: 'Địa chỉ email không hợp lệ.'
    });
  }
  return email;
}

function readPassword(value) {
  if (typeof value !== 'string' || value.length < passwordMinimum ||
      value.length > passwordMaximum || value.trim() !== value) {
    throw new AuthError(400, 'VALIDATION_FAILED', `Mật khẩu phải có ${passwordMinimum}–${passwordMaximum} ký tự và không có khoảng trắng đầu/cuối.`, {
      password: `Mật khẩu phải có ${passwordMinimum}–${passwordMaximum} ký tự.`
    });
  }
  return value;
}

function publicUser(actor) {
  return {
    id: actor.id,
    email: actor.email,
    roles: actor.roles,
    mfaEnabled: actor.mfaEnabled
  };
}

function accessToken(actor, mfa = actor.mfaEnabled) {
  return signJwt({
    sub: actor.id,
    ver: actor.authVersion,
    mfa: Boolean(mfa)
  });
}

function appBaseUrl() {
  const configured = process.env.APP_BASE_URL || (
    process.env.NODE_ENV === 'production' ? '' : `http://localhost:${process.env.PORT || 3000}`
  );
  let url;
  try {
    url = new URL(configured);
  } catch {
    throw new AuthError(503, 'APP_URL_NOT_CONFIGURED', 'APP_BASE_URL cần là URL công khai hợp lệ.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      (process.env.NODE_ENV === 'production' && url.protocol !== 'https:')) {
    throw new AuthError(503, 'APP_URL_NOT_CONFIGURED', 'APP_BASE_URL phải là HTTPS hợp lệ khi chạy production.');
  }
  return url.origin;
}

function makeActionToken(kind, userId, lifetimeMs) {
  const token = randomToken();
  return {
    token,
    record: {
      userId,
      tokenHash: hashToken(token),
      kind,
      expiresAt: new Date(Date.now() + lifetimeMs)
    }
  };
}

async function authenticatedActor(req, res, options) {
  return authenticateBearer(req, res, options);
}

router.post('/register', asyncRoute(async (req, res) => {
  const email = readEmail(req.body?.email);
  const password = readPassword(req.body?.password);
  await ensureAccessControl();
  const editorRole = await prisma.role.findUnique({ where: { name: 'editor' } });
  if (!editorRole) throw new Error('Editor role was not initialized.');
  const passwordHash = await hashPassword(password);
  const activation = makeActionToken('ACTIVATION', null, 24 * 60 * 60 * 1000);
  let user;
  try {
    user = await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          email,
          passwordHash,
          roles: { create: { role: { connect: { id: editorRole.id } } } }
        }
      });
      await tx.authToken.create({ data: { ...activation.record, userId: created.id } });
      return created;
    });
  } catch (error) {
    if (error.code === 'P2002') {
      throw new AuthError(409, 'EMAIL_ALREADY_REGISTERED', 'Địa chỉ email này đã được đăng ký.');
    }
    throw error;
  }
  try {
    await sendAccountLink({
      to: email,
      subject: 'Kích hoạt tài khoản Restaurant App',
      text: `Mở liên kết sau để kích hoạt tài khoản:\n${appBaseUrl()}/activate?token=${encodeURIComponent(activation.token)}\nLiên kết hết hạn sau 24 giờ.`
    });
  } catch (error) {
    await prisma.user.delete({ where: { id: user.id } });
    throw error;
  }
  return sendData(res, { email: user.email, activationRequired: true }, 201);
}));

router.post('/login', asyncRoute(async (req, res) => {
  const email = readEmail(req.body?.email);
  const password = typeof req.body?.password === 'string' && req.body.password.length <= passwordMaximum
    ? req.body.password
    : '';
  const user = await prisma.user.findUnique({ where: { email } });
  const passwordMatches = await verifyPassword(password, user?.passwordHash);
  if (!user || !passwordMatches) {
    throw new AuthError(401, 'INVALID_CREDENTIALS', 'Email hoặc mật khẩu không chính xác.');
  }
  if (!user.isActive) {
    throw new AuthError(403, 'ACCOUNT_NOT_ACTIVE', 'Hãy kích hoạt tài khoản từ liên kết trong email.');
  }

  const actor = await loadActor(user.id);
  if (!actor) throw new AuthError(403, 'ACCOUNT_NOT_ACTIVE', 'Tài khoản chưa được kích hoạt.');
  if (user.mfaEnabled) {
    return sendData(res, {
      mfaRequired: true,
      challengeToken: signJwt(
        { sub: user.id, ver: user.authVersion, purpose: 'mfa-challenge' },
        { expiresInSeconds: 300, audience: 'restaurant-mfa' }
      )
    });
  }
  return sendData(res, {
    mfaRequired: false,
    accessToken: accessToken(actor, false),
    user: publicUser(actor)
  });
}));

router.post('/mfa/verify', asyncRoute(async (req, res) => {
  const claims = verifyJwt(req.body?.challengeToken, { audience: 'restaurant-mfa' });
  if (!claims || claims.purpose !== 'mfa-challenge') {
    throw new AuthError(401, 'INVALID_MFA_CHALLENGE', 'Thử đăng nhập lại để nhận mã MFA mới.');
  }
  const user = await prisma.user.findUnique({ where: { id: claims.sub } });
  const step = user?.totpSecret
    ? matchingTotpStep(decryptSecret(user.totpSecret), req.body?.code)
    : null;
  if (!user || !user.isActive || !user.mfaEnabled ||
      claims.ver !== user.authVersion || step === null) {
    throw new AuthError(401, 'INVALID_MFA_CODE', 'Mã xác thực không hợp lệ hoặc đã hết hạn.');
  }
  const accepted = await prisma.user.updateMany({
    where: {
      id: user.id,
      mfaEnabled: true,
      OR: [{ lastTotpStep: null }, { lastTotpStep: { lt: BigInt(step) } }]
    },
    data: { lastTotpStep: BigInt(step) }
  });
  if (accepted.count !== 1) {
    throw new AuthError(401, 'INVALID_MFA_CODE', 'Mã xác thực này đã được sử dụng.');
  }
  const actor = await loadActor(user.id);
  return sendData(res, {
    accessToken: accessToken(actor, true),
    user: publicUser(actor)
  });
}));

router.post('/activate', asyncRoute(async (req, res) => {
  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  const record = await prisma.authToken.findUnique({
    where: { tokenHash: hashToken(token) }
  });
  if (!record || record.kind !== 'ACTIVATION' || record.expiresAt <= new Date()) {
    throw new AuthError(400, 'INVALID_OR_EXPIRED_TOKEN', 'Liên kết kích hoạt không hợp lệ hoặc đã hết hạn.');
  }
  await prisma.$transaction(async (tx) => {
    const consumed = await tx.authToken.deleteMany({
      where: { id: record.id, kind: 'ACTIVATION', expiresAt: { gt: new Date() } }
    });
    if (consumed.count !== 1) {
      throw new AuthError(400, 'INVALID_OR_EXPIRED_TOKEN', 'Liên kết kích hoạt đã được sử dụng hoặc hết hạn.');
    }
    await tx.user.update({ where: { id: record.userId }, data: { isActive: true } });
  });
  return sendData(res, { activated: true });
}));

router.post('/resend-activation', asyncRoute(async (req, res) => {
  const email = readEmail(req.body?.email);
  const user = await prisma.user.findUnique({ where: { email } });
  if (user && !user.isActive) {
    const activation = makeActionToken('ACTIVATION', user.id, 24 * 60 * 60 * 1000);
    await prisma.$transaction(async (tx) => {
      await tx.authToken.deleteMany({ where: { userId: user.id, kind: 'ACTIVATION' } });
      await tx.authToken.create({ data: activation.record });
    });
    await sendAccountLink({
      to: email,
      subject: 'Kích hoạt tài khoản Restaurant App',
      text: `Mở liên kết sau để kích hoạt tài khoản:\n${appBaseUrl()}/activate?token=${encodeURIComponent(activation.token)}\nLiên kết hết hạn sau 24 giờ.`
    });
  }
  return sendData(res, { message: 'Nếu tài khoản cần kích hoạt, email hướng dẫn sẽ được gửi.' }, 202);
}));

router.post('/password-reset/request', asyncRoute(async (req, res) => {
  const email = readEmail(req.body?.email);
  const user = await prisma.user.findUnique({ where: { email } });
  if (user && user.isActive) {
    const reset = makeActionToken('PASSWORD_RESET', user.id, 60 * 60 * 1000);
    await prisma.$transaction(async (tx) => {
      await tx.authToken.deleteMany({ where: { userId: user.id, kind: 'PASSWORD_RESET' } });
      await tx.authToken.create({ data: reset.record });
    });
    await sendAccountLink({
      to: email,
      subject: 'Đặt lại mật khẩu Restaurant App',
      text: `Mở liên kết sau để đặt lại mật khẩu:\n${appBaseUrl()}/reset-password?token=${encodeURIComponent(reset.token)}\nLiên kết hết hạn sau một giờ.`
    });
  }
  return sendData(res, { message: 'Nếu email tồn tại, hướng dẫn đặt lại mật khẩu sẽ được gửi.' }, 202);
}));

router.post('/password-reset/confirm', asyncRoute(async (req, res) => {
  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  const password = readPassword(req.body?.password);
  const record = await prisma.authToken.findUnique({
    where: { tokenHash: hashToken(token) }
  });
  if (!record || record.kind !== 'PASSWORD_RESET' || record.expiresAt <= new Date()) {
    throw new AuthError(400, 'INVALID_OR_EXPIRED_TOKEN', 'Liên kết đặt lại mật khẩu không hợp lệ hoặc đã hết hạn.');
  }
  const passwordHash = await hashPassword(password);
  await prisma.$transaction(async (tx) => {
    const consumed = await tx.authToken.deleteMany({
      where: { id: record.id, kind: 'PASSWORD_RESET', expiresAt: { gt: new Date() } }
    });
    if (consumed.count !== 1) {
      throw new AuthError(400, 'INVALID_OR_EXPIRED_TOKEN', 'Liên kết đặt lại đã được sử dụng hoặc hết hạn.');
    }
    await tx.user.update({
      where: { id: record.userId },
      data: { passwordHash, authVersion: { increment: 1 } }
    });
    await tx.authToken.deleteMany({ where: { userId: record.userId } });
    await tx.authSession.deleteMany({ where: { userId: record.userId } });
  });
  return sendData(res, { passwordReset: true });
}));

router.get('/me', asyncRoute(async (req, res) => {
  const actor = await authenticatedActor(req, res, { allowUnenrolledAdmin: true });
  if (!actor) return;
  return sendData(res, publicUser(actor));
}));

router.post('/mfa/setup', asyncRoute(async (req, res) => {
  const actor = await authenticatedActor(req, res, { allowUnenrolledAdmin: true });
  if (!actor) return;
  const secret = generateTotpSecret();
  await prisma.user.update({
    where: { id: actor.id },
    data: { pendingTotpSecret: encryptSecret(secret) }
  });
  return sendData(res, { secret, otpauthUrl: totpUri(secret, actor.email) });
}));

router.post('/mfa/enable', asyncRoute(async (req, res) => {
  const actor = await authenticatedActor(req, res, { allowUnenrolledAdmin: true });
  if (!actor) return;
  const user = await prisma.user.findUnique({ where: { id: actor.id } });
  const secret = user?.pendingTotpSecret ? decryptSecret(user.pendingTotpSecret) : null;
  const step = secret ? matchingTotpStep(secret, req.body?.code) : null;
  if (!user || !secret || step === null) {
    throw new AuthError(400, 'INVALID_MFA_CODE', 'Mã xác thực không hợp lệ hoặc đã hết hạn.');
  }
  const enabled = await prisma.user.updateMany({
    where: {
      id: actor.id,
      pendingTotpSecret: user.pendingTotpSecret,
      OR: [{ lastTotpStep: null }, { lastTotpStep: { lt: BigInt(step) } }]
    },
    data: {
      totpSecret: user.pendingTotpSecret,
      pendingTotpSecret: null,
      mfaEnabled: true,
      lastTotpStep: BigInt(step),
      authVersion: { increment: 1 }
    }
  });
  if (enabled.count !== 1) {
    throw new AuthError(400, 'INVALID_MFA_CODE', 'Mã xác thực này đã được sử dụng.');
  }
  const updatedActor = await loadActor(actor.id);
  return sendData(res, {
    mfaEnabled: true,
    accessToken: accessToken(updatedActor, true),
    user: publicUser(updatedActor)
  });
}));

router.post('/mfa/disable', asyncRoute(async (req, res) => {
  const actor = await authenticatedActor(req, res);
  if (!actor) return;
  if (actor.roles.includes('admin')) {
    throw new AuthError(403, 'ADMIN_MFA_REQUIRED', 'Không thể tắt MFA cho tài khoản quản trị viên.');
  }
  const user = await prisma.user.findUnique({ where: { id: actor.id } });
  const passwordMatches = await verifyPassword(req.body?.password, user?.passwordHash);
  const step = user?.mfaEnabled && user.totpSecret
    ? matchingTotpStep(decryptSecret(user.totpSecret), req.body?.code)
    : null;
  if (!user?.mfaEnabled || !passwordMatches || step === null) {
    throw new AuthError(401, 'REAUTHENTICATION_FAILED', 'Mật khẩu hoặc mã MFA không chính xác.');
  }
  const disabled = await prisma.user.updateMany({
    where: {
      id: actor.id,
      mfaEnabled: true,
      OR: [{ lastTotpStep: null }, { lastTotpStep: { lt: BigInt(step) } }]
    },
    data: {
      totpSecret: null,
      pendingTotpSecret: null,
      mfaEnabled: false,
      lastTotpStep: BigInt(step),
      authVersion: { increment: 1 }
    }
  });
  if (disabled.count !== 1) {
    throw new AuthError(401, 'REAUTHENTICATION_FAILED', 'Mã xác thực này đã được sử dụng.');
  }
  return sendData(res, { mfaEnabled: false });
}));

router.post('/logout', asyncRoute(async (req, res) => {
  const actor = await authenticatedActor(req, res, { allowUnenrolledAdmin: true });
  if (!actor) return;
  await prisma.user.update({
    where: { id: actor.id },
    data: { authVersion: { increment: 1 } }
  });
  return sendData(res, { loggedOut: true });
}));

module.exports = { router };
