const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const prisma = require('../auth/prisma');
const { loadActor } = require('../auth/access');
const {
  normalizeEmail,
  hashToken,
  randomToken,
  verifyPassword,
  decryptSecret,
  matchingTotpStep
} = require('../auth/security');

const router = express.Router();
const cookieName = 'restaurant_ssr';
const sessionLifetimeMs = 8 * 60 * 60 * 1000;
const ssrLoginLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => res.status(429).send(page('Thử lại sau', '<h1>Quá nhiều lần thử</h1><p>Thử lại sau ít phút.</p>'))
});

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[character]);
}

function readCookie(req, name) {
  const cookies = (req.headers.cookie || '').split(';');
  for (const cookie of cookies) {
    const separator = cookie.indexOf('=');
    if (separator < 0) continue;
    if (cookie.slice(0, separator).trim() === name) {
      try {
        return decodeURIComponent(cookie.slice(separator + 1).trim());
      } catch {
        return '';
      }
    }
  }
  return '';
}

function setSessionCookie(res, token) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${cookieName}=${encodeURIComponent(token)}; Path=/ssr; HttpOnly; SameSite=Lax; Max-Age=${sessionLifetimeMs / 1000}${secure}`
  );
}

function clearSessionCookie(res) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${cookieName}=; Path=/ssr; HttpOnly; SameSite=Lax; Max-Age=0${secure}`
  );
}

async function createSession(res, { userId = null, mfaVerified = false } = {}) {
  const token = randomToken();
  const csrfToken = randomToken(24);
  const session = await prisma.authSession.create({
    data: {
      userId,
      tokenHash: hashToken(token),
      csrfToken,
      mfaVerified,
      expiresAt: new Date(Date.now() + sessionLifetimeMs)
    }
  });
  setSessionCookie(res, token);
  return session;
}

async function loadSession(req, res) {
  const token = readCookie(req, cookieName);
  if (!token) return createSession(res);
  const session = await prisma.authSession.findUnique({
    where: { tokenHash: hashToken(token) }
  });
  if (!session || session.expiresAt <= new Date()) {
    if (session) await prisma.authSession.delete({ where: { id: session.id } });
    clearSessionCookie(res);
    return createSession(res);
  }
  return session;
}

function page(title, content) {
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · Bếp Nhà</title><link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/spa.css"></head><body><main class="page-shell"><div class="spa-page"><section class="panel auth-panel"><a class="brand" href="/dishes">Bếp<span>Nhà</span></a>${content}</section></div></main></body></html>`;
}

function csrfFormToken(session) {
  return `<input type="hidden" name="_csrf" value="${escapeHtml(session.csrfToken)}">`;
}

function checkCsrf(req, res, session) {
  const supplied = typeof req.body?._csrf === 'string' ? req.body._csrf : '';
  const expected = session.csrfToken;
  const valid = supplied.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
  if (valid) return true;
  res.status(403).send(page('Yêu cầu không hợp lệ', '<h1>Yêu cầu không hợp lệ</h1><p>Tải lại trang đăng nhập rồi thử lại.</p>'));
  return false;
}

function authForm(session, errorMessage = '') {
  return page('Đăng nhập SSR', `
    <p class="eyebrow">SSR · Phiên máy chủ</p><h1>Đăng nhập</h1>
    ${errorMessage ? `<p class="error-box" role="alert">${escapeHtml(errorMessage)}</p>` : ''}
    <form class="form-stack" method="post" action="/ssr/login">
      ${csrfFormToken(session)}
      <label class="field"><span class="field-label">Email</span><input name="email" type="email" autocomplete="username" required maxlength="254"></label>
      <label class="field"><span class="field-label">Mật khẩu</span><input name="password" type="password" autocomplete="current-password" required></label>
      <button type="submit">Đăng nhập</button>
    </form>
    <p class="hint">MFA được xác minh tiếp theo nếu đã bật trong tài khoản.</p>
    <p><a href="/login">Mở đăng nhập CSR</a></p>`);
}

router.use(async (req, res, next) => {
  try {
    req.webSession = await loadSession(req, res);
    res.set('Cache-Control', 'no-store');
    return next();
  } catch (error) {
    return next(error);
  }
});

router.get('/login', (req, res) => {
  if (req.webSession.userId && req.webSession.mfaVerified) {
    return res.redirect('/ssr/dashboard');
  }
  return res.send(authForm(req.webSession));
});

router.post('/login', ssrLoginLimit, async (req, res, next) => {
  try {
    if (!checkCsrf(req, res, req.webSession)) return;
    const email = normalizeEmail(req.body?.email);
    const password = typeof req.body?.password === 'string' && req.body.password.length <= 128
      ? req.body.password
      : '';
    const user = await prisma.user.findUnique({
      where: { email },
      include: { roles: { include: { role: true } } }
    });
    const validPassword = await verifyPassword(password, user?.passwordHash);
    if (!user || !user.isActive || !validPassword) {
      return res.status(401).send(authForm(req.webSession, 'Email hoặc mật khẩu không chính xác.'));
    }
    if (user.roles?.some(({ role }) => role.name === 'admin') && !user.mfaEnabled) {
      return res.status(403).send(authForm(req.webSession, 'Quản trị viên cần thiết lập MFA trong đăng nhập CSR trước.'));
    }
    await prisma.authSession.delete({ where: { id: req.webSession.id } });
    await createSession(res, {
      userId: user.id,
      mfaVerified: !user.mfaEnabled
    });
    return res.redirect(user.mfaEnabled ? '/ssr/mfa' : '/ssr/dashboard');
  } catch (error) {
    return next(error);
  }
});

router.get('/mfa', async (req, res, next) => {
  try {
    if (!req.webSession.userId || req.webSession.mfaVerified) return res.redirect('/ssr/login');
    const session = req.webSession;
    return res.send(page('Xác minh MFA', `
      <p class="eyebrow">SSR · MFA</p><h1>Xác minh đăng nhập</h1>
      <p>Nhập mã 6 chữ số từ ứng dụng xác thực.</p>
      <form class="form-stack" method="post" action="/ssr/mfa">
        ${csrfFormToken(session)}
        <label class="field"><span class="field-label">Mã xác thực</span><input name="code" inputmode="numeric" pattern="[0-9]{6}" autocomplete="one-time-code" required></label>
        <button type="submit">Xác minh</button>
      </form>`));
  } catch (error) {
    return next(error);
  }
});

router.post('/mfa', ssrLoginLimit, async (req, res, next) => {
  try {
    const session = req.webSession;
    if (!checkCsrf(req, res, session)) return;
    if (!session.userId || session.mfaVerified) return res.redirect('/ssr/login');
    const user = await prisma.user.findUnique({ where: { id: session.userId } });
    const step = user?.totpSecret
      ? matchingTotpStep(decryptSecret(user.totpSecret), req.body?.code)
      : null;
    if (!user || !user.isActive || !user.mfaEnabled || step === null) {
      return res.status(401).send(page('Mã không hợp lệ', `
        <h1>Mã xác thực không hợp lệ</h1><p>Thử lại với mã mới từ ứng dụng xác thực.</p>
        <a class="button" href="/ssr/mfa">Thử lại</a>`));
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
      return res.status(401).send(page('Mã đã được sử dụng', `
        <h1>Mã xác thực này đã được sử dụng</h1><p>Chờ mã mới từ ứng dụng xác thực rồi thử lại.</p>
        <a class="button" href="/ssr/mfa">Thử lại</a>`));
    }
    await prisma.authSession.delete({ where: { id: session.id } });
    await createSession(res, { userId: user.id, mfaVerified: true });
    return res.redirect('/ssr/dashboard');
  } catch (error) {
    return next(error);
  }
});

async function requireSSRUser(req, res) {
  const session = req.webSession;
  if (!session.userId) {
    res.redirect('/ssr/login');
    return null;
  }
  if (!session.mfaVerified) {
    res.redirect('/ssr/mfa');
    return null;
  }
  const actor = await loadActor(session.userId);
  if (!actor) {
    await prisma.authSession.delete({ where: { id: session.id } });
    clearSessionCookie(res);
    res.redirect('/ssr/login');
    return null;
  }
  if (actor.roles.includes('admin') && !actor.mfaEnabled) {
    res.status(403).send(page('MFA bắt buộc', '<h1>Quản trị viên cần bật MFA.</h1><p>Đăng nhập CSR để thiết lập ứng dụng xác thực.</p>'));
    return null;
  }
  return actor;
}

router.get('/dashboard', async (req, res, next) => {
  try {
    const actor = await requireSSRUser(req, res);
    if (!actor) return;
    const adminLink = actor.roles.includes('admin')
      ? '<li><a href="/ssr/admin">Khu vực quản trị SSR</a></li>'
      : '';
    return res.send(page('Bảng điều khiển SSR', `
      <p class="eyebrow">SSR · Đã xác thực</p><h1>Xin chào ${escapeHtml(actor.email)}</h1>
      <p>Vai trò: ${escapeHtml(actor.roles.join(', ') || 'chưa gán')}</p>
      <p>MFA: ${actor.mfaEnabled ? 'Đã bật' : 'Chưa bật'}</p>
      <ul>${adminLink}<li><a href="/login">Đăng nhập CSR để quản lý tài khoản/MFA</a></li></ul>
      <form method="post" action="/ssr/logout">${csrfFormToken(req.webSession)}<button type="submit">Đăng xuất</button></form>`));
  } catch (error) {
    return next(error);
  }
});

router.get('/admin', async (req, res, next) => {
  try {
    const actor = await requireSSRUser(req, res);
    if (!actor) return;
    if (!actor.roles.includes('admin')) {
      return res.status(403).send(page('Không đủ quyền', '<h1>Bạn không có quyền truy cập.</h1><a href="/ssr/dashboard">Quay lại</a>'));
    }
    return res.send(page('Quản trị SSR', `
      <p class="eyebrow">SSR · RBAC</p><h1>Khu vực quản trị</h1>
      <p>Quyền được tính từ role hiện tại của tài khoản ${escapeHtml(actor.email)}.</p>
      <p>API quản lý dữ liệu dùng phiên CSR/JWT riêng; đăng nhập lại để tiếp tục.</p>
      <p><a href="/login">Mở đăng nhập CSR</a></p>
      <a href="/ssr/dashboard">Quay lại bảng điều khiển</a>`));
  } catch (error) {
    return next(error);
  }
});

router.post('/logout', async (req, res, next) => {
  try {
    if (!checkCsrf(req, res, req.webSession)) return;
    await prisma.authSession.delete({ where: { id: req.webSession.id } });
    clearSessionCookie(res);
    return res.redirect('/ssr/login');
  } catch (error) {
    return next(error);
  }
});

module.exports = { router };
