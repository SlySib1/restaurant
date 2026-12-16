/**
 * Bài 2: MFA TOTP cho web SSR (/auth/mfa/*).
 *
 * Luồng đăng nhập khi tài khoản đã bật MFA:
 *   POST /auth/login (mật khẩu đúng)
 *     → tạo session mới chỉ chứa pendingMfa (không có userId) → chuyển tới /auth/mfa/verify
 *   POST /auth/mfa/verify (mã TOTP 6 số hoặc mã khôi phục)
 *     → đúng: xoá pendingMfa, tạo session id mới, gán userId → vào /admin hoặc trang trước đó
 *     → sai: đếm vào bộ đếm LoginAttempt (dùng chung với API); đủ 5 lần thì khoá 15 phút
 *     → dùng lại mã TOTP / mã khôi phục đã dùng: từ chối và khoá tạm ngay
 *
 * Quản lý MFA (chỉ khi đã đăng nhập đầy đủ):
 *   GET  /auth/mfa                 trạng thái MFA + số mã khôi phục còn lại
 *   POST /auth/mfa/setup           sinh secret tạm (hiện QR + secret ở bước GET)
 *   GET  /auth/mfa/setup           hiện QR + secret nhập tay (chỉ đọc)
 *   POST /auth/mfa/enable          nhập đúng 1 mã TOTP mới bật MFA, trả 10 mã khôi phục
 *   POST /auth/mfa/recovery-codes  tạo lại mã khôi phục (cần mật khẩu + mã hiện tại)
 *   POST /auth/mfa/disable         tắt MFA (cần mật khẩu + mã hiện tại)
 *   POST /auth/mfa/cancel          huỷ phiên chờ MFA, quay lại đăng nhập
 */
const express = require('express');
const QRCode = require('qrcode');
const mfaService = require('../lib/mfaService');
const { maskEmail } = require('../lib/security');
const { flash, requireAuth } = require('../lib/authMiddleware');
const {
  getLoginThrottle,
  recordLoginFailure,
  lockLoginFailures,
  clearLoginFailures,
  LOCK_THRESHOLD,
  LOCK_MINUTES
} = require('../lib/loginThrottle');
const { regenerateSession, saveSession } = require('../lib/sessionHelpers');
const { mfaVerifyLimiter, mfaManageLimiter } = require('../lib/rateLimits');

const router = express.Router();
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_FAILURES = LOCK_THRESHOLD;

function safeNextPath(value) {
  const target = typeof value === 'string' ? value : '';
  if (!target.startsWith('/') || target.startsWith('//') || target.startsWith('/\\')) return null;
  if (target.startsWith('/auth/')) return null;
  return target;
}

function formatSecret(secret) {
  return String(secret || '').replace(/(.{4})/g, '$1 ').trim();
}

async function qrDataUri(otpauthUrl) {
  const svg = await QRCode.toString(otpauthUrl, { type: 'svg', margin: 1, width: 220 });
  return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
}

function getPendingMfa(req) {
  const pending = req.session ? req.session.pendingMfa : null;
  if (!pending || typeof pending.userId !== 'string') return null;
  if (Number(pending.expiresAt) < Date.now()) return null;
  return pending;
}

function renderLocked(res, retryAfterSeconds, prefix) {
  const minutes = Math.max(Math.ceil(Number(retryAfterSeconds || 0) / 60), 1);
  return res.status(429).render('auth/message', {
    title: 'Tạm thời bị khoá',
    heading: 'Xác thực hai bước tạm thời bị khoá',
    message:
      (prefix ? prefix + ' ' : '') +
      `Bạn đã nhập sai quá nhiều lần. Vui lòng thử lại sau khoảng ${minutes} phút.`,
    tone: 'error',
    links: [{ href: '/auth/login', label: 'Quay lại đăng nhập' }]
  });
}

async function loadPendingUser(req) {
  const pending = getPendingMfa(req);
  if (!pending) return { pending: null, user: null };
  const user = await mfaService.loadMfaUser(pending.userId);
  if (
    !user ||
    !user.emailVerifiedAt ||
    !user.mfaEnabled ||
    Number(user.tokenVersion) !== Number(pending.tokenVersion)
  ) {
    return { pending: null, user: null };
  }
  return { pending, user };
}

async function renderVerify(res, user, { errors = [], status = 200, remaining }) {
  return res.status(status).render('auth/mfa-verify', {
    errors,
    maskedEmail: maskEmail(user.email),
    remaining: remaining === undefined ? MAX_FAILURES : remaining
  });
}

// ---- Bước 2 khi đăng nhập: nhập mã TOTP hoặc mã khôi phục ----
router.get('/verify', async (req, res, next) => {
  if (req.user) return res.redirect(303, '/dishes');
  try {
    const { pending, user } = await loadPendingUser(req);
    if (!pending || !user) {
      if (req.session) delete req.session.pendingMfa;
      flash(req, 'error', 'Phiên xác thực hai bước đã hết hạn. Vui lòng đăng nhập lại.');
      return res.redirect(303, '/auth/login');
    }
    const throttle = await getLoginThrottle(user.email);
    if (throttle.locked) {
      delete req.session.pendingMfa;
      await saveSession(req);
      return renderLocked(res, throttle.retryAfterSeconds);
    }
    return renderVerify(res, user, { remaining: Math.max(MAX_FAILURES - throttle.failedCount, 1) });
  } catch (error) {
    return next(error);
  }
});

router.post('/verify', mfaVerifyLimiter, async (req, res, next) => {
  try {
    const { pending, user } = await loadPendingUser(req);
    if (!pending || !user) {
      if (req.session) delete req.session.pendingMfa;
      await saveSession(req);
      flash(req, 'error', 'Phiên xác thực hai bước đã hết hạn. Vui lòng đăng nhập lại.');
      return res.redirect(303, '/auth/login');
    }

    const throttle = await getLoginThrottle(user.email);
    if (throttle.locked) {
      delete req.session.pendingMfa;
      await saveSession(req);
      return renderLocked(res, throttle.retryAfterSeconds);
    }

    const code = String(req.body.code || '').replace(/\s+/g, '');
    const recoveryCode = String(req.body.recoveryCode || '').trim();
    if (!code && !recoveryCode) {
      return renderVerify(res, user, {
        status: 400,
        errors: ['Vui lòng nhập mã xác thực 6 chữ số hoặc mã khôi phục.'],
        remaining: Math.max(MAX_FAILURES - throttle.failedCount, 1)
      });
    }

    const result = await mfaService.verifySecondFactor(user, {
      code: recoveryCode ? undefined : code,
      recoveryCode: recoveryCode || undefined
    });

    if (!result.ok) {
      if (result.reason === 'replayed') {
        // Dùng lại mã đã dùng: từ chối và khoá tạm tài khoản.
        await lockLoginFailures(user.email);
        delete req.session.pendingMfa;
        await saveSession(req);
        return renderLocked(res, LOCK_MINUTES * 60, 'Mã xác thực đã được dùng trước đó nên bị từ chối.');
      }
      const status = await recordLoginFailure(user.email);
      if (status.locked) {
        delete req.session.pendingMfa;
        await saveSession(req);
        return renderLocked(res, status.retryAfterSeconds);
      }
      return renderVerify(res, user, {
        status: 401,
        errors: [
          recoveryCode
            ? 'Mã khôi phục không đúng hoặc đã được dùng.'
            : 'Mã xác thực không đúng. Kiểm tra đồng hồ thiết bị và thử lại.'
        ],
        remaining: Math.max(MAX_FAILURES - status.failedCount, 0)
      });
    }

    // Đúng yếu tố thứ hai: hoàn tất đăng nhập bằng session id mới.
    await clearLoginFailures(user.email);
    await regenerateSession(req);
    req.session.userId = user.id;
    if (pending.rememberMe) {
      req.session.cookie.maxAge = 30 * 24 * 60 * 60 * 1000;
    }
    flash(req, 'success', `Xin chào ${user.name}, bạn đã đăng nhập thành công.`);
    await saveSession(req);
    return res.redirect(303, safeNextPath(pending.next) || '/dishes');
  } catch (error) {
    return next(error);
  }
});

// Huỷ phiên chờ MFA (POST — không dùng GET để đổi trạng thái phiên).
router.post('/cancel', async (req, res, next) => {
  try {
    if (req.session) delete req.session.pendingMfa;
    await saveSession(req);
    flash(req, 'info', 'Đã huỷ phiên xác thực hai bước.');
    return res.redirect(303, '/auth/login');
  } catch (error) {
    return next(error);
  }
});

// ---- Trang quản lý MFA (yêu cầu đăng nhập đầy đủ) ----
router.get('/', requireAuth, async (req, res, next) => {
  try {
    const [user, remaining] = await Promise.all([
      mfaService.loadMfaUser(req.user.id),
      mfaService.remainingRecoveryCodes(req.user.id)
    ]);
    if (!user) return res.redirect(303, '/auth/login');
    const hasPendingSetup = !user.mfaEnabled && Boolean(user.pendingTotpSecret);
    return res.render('auth/mfa-settings', {
      errors: [],
      mfaEnabled: user.mfaEnabled,
      remainingRecoveryCodes: remaining,
      hasPendingSetup
    });
  } catch (error) {
    return next(error);
  }
});

// Sinh secret tạm mới rồi chuyển sang trang hiện QR (GET chỉ đọc).
router.post('/setup', requireAuth, mfaManageLimiter, async (req, res, next) => {
  try {
    const result = await mfaService.startSetup(req.user.id);
    if (!result.ok) {
      flash(req, 'error', 'Tài khoản đã bật MFA hoặc không thể tạo thiết lập mới.');
      return res.redirect(303, '/auth/mfa');
    }
    return res.redirect(303, '/auth/mfa/setup');
  } catch (error) {
    return next(error);
  }
});

router.get('/setup', requireAuth, async (req, res, next) => {
  try {
    const setup = await mfaService.getPendingSetup(req.user.id);
    if (!setup) {
      flash(req, 'error', 'Chưa có thiết lập MFA nào đang chờ. Hãy bấm nút bật MFA để bắt đầu.');
      return res.redirect(303, '/auth/mfa');
    }
    return res.render('auth/mfa-setup', {
      errors: [],
      formattedSecret: formatSecret(setup.secret),
      qrDataUri: await qrDataUri(setup.otpauthUrl)
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/enable', requireAuth, mfaManageLimiter, async (req, res, next) => {
  try {
    const code = String(req.body.code || '').replace(/\s+/g, '');
    const result = await mfaService.enableMfa(req.user.id, code);
    if (!result.ok) {
      if (result.reason === 'already_enabled') {
        flash(req, 'info', 'MFA đã được bật trước đó.');
        return res.redirect(303, '/auth/mfa');
      }
      const setup = await mfaService.getPendingSetup(req.user.id);
      if (!setup) {
        flash(req, 'error', 'Thiết lập MFA đã hết hạn. Hãy bắt đầu lại.');
        return res.redirect(303, '/auth/mfa');
      }
      return res.status(400).render('auth/mfa-setup', {
        errors: ['Mã xác thực không đúng. MFA chưa được bật — hãy kiểm tra ứng dụng xác thực và nhập lại mã 6 chữ số.'],
        formattedSecret: formatSecret(setup.secret),
        qrDataUri: await qrDataUri(setup.otpauthUrl)
      });
    }
    // Mã khôi phục chỉ hiện một lần duy nhất ngay sau khi bật.
    return res.render('auth/mfa-recovery-codes', {
      codes: result.codes,
      heading: 'Đã bật xác thực hai bước',
      note: 'Đây là 10 mã khôi phục dùng một lần. Mỗi mã chỉ dùng được một lần khi bạn không có ứng dụng xác thực. Hãy lưu chúng ở nơi an toàn — trang này không hiển thị lại lần nữa.'
    });
  } catch (error) {
    return next(error);
  }
});

function confirmErrorMessage(reason) {
  if (reason === 'invalid_password') return 'Mật khẩu không đúng. MFA không thay đổi.';
  if (reason === 'replayed') return 'Mã đã được dùng trước đó. MFA không thay đổi.';
  if (reason === 'not_enabled') return 'Tài khoản chưa bật MFA.';
  return 'Mã xác thực hoặc mã khôi phục không đúng. MFA không thay đổi.';
}

router.post('/recovery-codes', requireAuth, mfaManageLimiter, async (req, res, next) => {
  try {
    const check = await mfaService.confirmFactor(req.user.id, {
      password: req.body.password,
      code: req.body.code,
      recoveryCode: req.body.recoveryCode
    });
    if (!check.ok) {
      flash(req, 'error', confirmErrorMessage(check.reason));
      return res.redirect(303, '/auth/mfa');
    }
    const codes = await mfaService.regenerateRecoveryCodes(req.user.id);
    return res.render('auth/mfa-recovery-codes', {
      codes,
      heading: 'Đã tạo lại mã khôi phục',
      note: 'Các mã khôi phục cũ đã bị vô hiệu hoá. Đây là 10 mã mới dùng một lần — hãy lưu lại ngay vì trang này không hiển thị lại lần nữa.'
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/disable', requireAuth, mfaManageLimiter, async (req, res, next) => {
  try {
    const check = await mfaService.confirmFactor(req.user.id, {
      password: req.body.password,
      code: req.body.code,
      recoveryCode: req.body.recoveryCode
    });
    if (!check.ok) {
      flash(req, 'error', confirmErrorMessage(check.reason));
      return res.redirect(303, '/auth/mfa');
    }
    await mfaService.disableMfa(req.user.id);
    flash(req, 'success', 'Đã tắt xác thực hai bước và vô hiệu hoá mọi mã khôi phục.');
    return res.redirect(303, '/auth/mfa');
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
