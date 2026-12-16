const express = require('express');
const { prisma } = require('../../lib/prisma');
const security = require('../../lib/security');
const { ok, fail } = require('../../lib/apiHelpers');
const { issueCaptchaToken, verifyCaptchaToken } = require('../../lib/captchaToken');
const {
  getLoginThrottle,
  recordLoginFailure,
  clearLoginFailures
} = require('../../lib/loginThrottle');
const { signAccessToken, accessTtlSeconds } = require('../../lib/jwt');
const {
  readRefreshCookie,
  setRefreshCookie,
  clearRefreshCookie,
  issueRefreshToken,
  rotateRefreshToken,
  revokeRefreshToken
} = require('../../lib/refreshTokens');
const authService = require('../../lib/authService');
const { captchaSvg } = require('../../lib/captcha');
const { isAllowedOrigin } = require('../../lib/cors');
const { requireApiAuth } = require('../../lib/apiAuth');
const {
  apiRegisterLimiter,
  apiLoginLimiter,
  apiOtpLimiter,
  apiResendOtpLimiter,
  apiForgotPasswordLimiter,
  apiResetPasswordLimiter
} = require('../../lib/rateLimits');

const router = express.Router();

function publicUser(user) {
  // Role luôn lấy từ bản ghi database, không lấy từ body/header do client gửi.
  return { id: user.id, name: user.name, email: user.email, role: user.role };
}

function clientBaseUrl(req) {
  const configured = String(process.env.APP_ORIGIN || process.env.APP_BASE_URL || '').trim();
  if (configured) return configured.replace(/\/+$/, '');
  return `${req.protocol}://${req.get('host')}`;
}

// Cookie refresh token chỉ nhận từ origin hợp lệ.
function rejectForeignOrigin(req, res) {
  const origin = req.get('origin');
  if (origin && !isAllowedOrigin(origin, req)) {
    fail(res, 403, 'FORBIDDEN', 'Nguồn gửi yêu cầu không được phép.');
    return true;
  }
  return false;
}

// ---- CAPTCHA (SVG + token đã ký, không cần phiên) ----
router.get('/captcha', (req, res) => {
  const { token, code } = issueCaptchaToken();
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  return ok(res, 200, {
    captchaToken: token,
    svg: captchaSvg(code),
    expiresIn: Math.round(security.CAPTCHA_TTL_MS / 1000)
  });
});

// ---- Đăng ký ----
router.post('/register', apiRegisterLimiter, async (req, res) => {
  const body = req.body || {};
  const name = String(body.name || '').trim();
  const email = security.normalizeEmail(body.email);
  const password = String(body.password || '');
  const confirmPassword = body.confirmPassword === undefined ? password : String(body.confirmPassword);

  // Xác minh CAPTCHA ở server TRƯỚC khi băm mật khẩu.
  if (!body.captcha || !body.captchaToken) {
    return fail(res, 400, 'CAPTCHA_REQUIRED', 'Vui lòng nhập mã xác nhận.');
  }
  if (!verifyCaptchaToken(String(body.captchaToken), String(body.captcha))) {
    return fail(res, 400, 'CAPTCHA_INVALID', 'Mã xác nhận không đúng hoặc đã hết hạn. Vui lòng lấy mã mới.');
  }

  const fields = [];
  const nameError = security.validateName(name);
  if (nameError) fields.push({ field: 'name', message: nameError });
  if (!security.isValidEmail(email)) fields.push({ field: 'email', message: 'Email không hợp lệ.' });
  const passwordError = security.validatePassword(password);
  if (passwordError) fields.push({ field: 'password', message: passwordError });
  if (password !== confirmPassword) fields.push({ field: 'confirmPassword', message: 'Mật khẩu nhập lại không khớp.' });
  if (fields.length > 0) {
    return fail(res, 400, 'VALIDATION_ERROR', fields[0].message, { fields });
  }

  // Trường role trong body bị bỏ qua hoàn toàn: role do server quyết định (viewer).
  const existing = await prisma.user.findUnique({ where: { email } });
  const passwordHash = await security.hashPassword(password);

  if (existing && existing.emailVerifiedAt) {
    // Không tiết lộ email đã tồn tại: cùng status và cùng nội dung với email mới.
    return ok(res, 202, { message: authService.GENERIC_REGISTER_MESSAGE });
  }

  let user;
  if (existing) {
    user = await prisma.user.update({
      where: { id: existing.id },
      data: { name, passwordHash, role: 'viewer' }
    });
  } else {
    user = await prisma.user.create({
      data: { name, email, passwordHash, role: 'viewer' }
    });
  }

  try {
    await authService.issueVerificationOtp(user);
  } catch (error) {
    if (error.name === 'EmailDeliveryError') {
      return fail(res, 503, 'EMAIL_DELIVERY_FAILED', 'Chưa thể gửi email xác minh. Vui lòng thử lại sau.');
    }
    throw error;
  }

  return ok(res, 202, { message: authService.GENERIC_REGISTER_MESSAGE });
});

// ---- Kích hoạt tài khoản bằng OTP ----
router.post('/verify-otp', apiOtpLimiter, async (req, res) => {
  const email = security.normalizeEmail(req.body && req.body.email);
  const code = String((req.body && req.body.code) || '').replace(/\D/g, '');
  const invalid = () => fail(res, 400, 'INVALID_OTP', 'Mã xác minh không đúng hoặc đã hết hạn.');

  if (!security.isValidEmail(email) || code.length !== security.OTP_LENGTH) return invalid();
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) return invalid();

  const result = await authService.checkActivationOtp(user.id, code);
  if (!result.ok) return invalid();

  // Kích hoạt không trả accessToken; người dùng phải đăng nhập riêng.
  return ok(res, 200, { message: 'Tài khoản đã được kích hoạt. Vui lòng đăng nhập.' });
});

router.post('/resend-otp', apiResendOtpLimiter, async (req, res) => {
  const email = security.normalizeEmail(req.body && req.body.email);
  if (security.isValidEmail(email)) {
    const user = await prisma.user.findUnique({ where: { email } });
    if (user && !user.emailVerifiedAt) {
      try {
        await authService.resendActivationOtp(user);
      } catch (error) {
        if (error.name !== 'EmailDeliveryError') throw error;
      }
    }
  }
  // Phản hồi luôn giống nhau để không tiết lộ email có tồn tại hay không.
  return ok(res, 202, {
    message: 'Nếu email này đang chờ kích hoạt, chúng tôi đã gửi mã xác minh mới. Hãy kiểm tra hộp thư.'
  });
});

// ---- Đăng nhập (trả JWT) ----
router.post('/login', apiLoginLimiter, async (req, res) => {
  const body = req.body || {};
  const email = security.normalizeEmail(body.email);
  const password = String(body.password || '');

  try {
    const throttle = await getLoginThrottle(email);
    if (throttle.locked) {
      res.set('Retry-After', String(throttle.retryAfterSeconds));
      return fail(
        res,
        429,
        'RATE_LIMITED',
        'Tài khoản tạm thời bị khoá do đăng nhập sai quá nhiều lần. Vui lòng thử lại sau.',
        { retryAfterSeconds: throttle.retryAfterSeconds }
      );
    }

    if (throttle.captchaRequired) {
      if (!body.captchaToken || !body.captcha) {
        return fail(res, 200, 'CAPTCHA_REQUIRED', 'Vui lòng nhập mã xác nhận để tiếp tục đăng nhập.', {
          captchaRequired: true
        });
      }
      if (!verifyCaptchaToken(String(body.captchaToken), String(body.captcha))) {
        return fail(res, 200, 'CAPTCHA_INVALID', 'Mã xác nhận không đúng hoặc đã hết hạn. Vui lòng lấy mã mới.', {
          captchaRequired: true
        });
      }
    }

    const user = security.isValidEmail(email) ? await prisma.user.findUnique({ where: { email } }) : null;
    const passwordMatches = await security.verifyPassword(
      password,
      user ? user.passwordHash : authService.TIMING_EQUALIZER_HASH
    );

    if (!user || !passwordMatches) {
      const status = await recordLoginFailure(email || '(empty)');
      if (status.locked) {
        res.set('Retry-After', String(status.retryAfterSeconds));
        return fail(
          res,
          429,
          'RATE_LIMITED',
          'Tài khoản tạm thời bị khoá do đăng nhập sai quá nhiều lần. Vui lòng thử lại sau.',
          { retryAfterSeconds: status.retryAfterSeconds }
        );
      }
      // Hợp đồng của bài: sai thông tin trả INVALID_CREDENTIALS với status 200.
      return fail(res, 200, 'INVALID_CREDENTIALS', 'Email hoặc mật khẩu không đúng.', {
        captchaRequired: status.captchaRequired
      });
    }

    if (!user.emailVerifiedAt) {
      // Tài khoản pending: không có accessToken.
      return fail(res, 200, 'ACCOUNT_NOT_ACTIVATED', 'Tài khoản chưa được kích hoạt. Vui lòng nhập mã xác minh đã gửi tới email.');
    }

    await clearLoginFailures(email);

    const accessToken = signAccessToken(user);
    const refresh = await issueRefreshToken(user.id, body.rememberMe === true || body.rememberMe === 'true');
    setRefreshCookie(res, req, refresh);

    return ok(res, 200, {
      accessToken,
      tokenType: 'Bearer',
      expiresIn: accessTtlSeconds(),
      user: publicUser(user)
    });
  } catch (error) {
    console.error('Lỗi đăng nhập API:', error);
    return fail(res, 500, 'INTERNAL_ERROR', 'Máy chủ đang gặp sự cố. Vui lòng thử lại sau.');
  }
});

// ---- Làm mới access token bằng refresh token (cookie httpOnly) ----
router.post('/refresh', async (req, res) => {
  if (rejectForeignOrigin(req, res)) return;
  const raw = readRefreshCookie(req);
  if (!raw) return fail(res, 401, 'UNAUTHORIZED', 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.');

  const rotated = await rotateRefreshToken(raw);
  if (!rotated) {
    clearRefreshCookie(res);
    return fail(res, 401, 'UNAUTHORIZED', 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.');
  }

  setRefreshCookie(res, req, rotated);
  const accessToken = signAccessToken(rotated.user);
  return ok(res, 200, {
    accessToken,
    tokenType: 'Bearer',
    expiresIn: accessTtlSeconds(),
    user: publicUser(rotated.user)
  });
});

router.post('/logout', async (req, res) => {
  if (rejectForeignOrigin(req, res)) return;
  await revokeRefreshToken(readRefreshCookie(req));
  clearRefreshCookie(res);
  return ok(res, 200, { message: 'Đã đăng xuất.' });
});

router.get('/me', requireApiAuth, (req, res) => {
  return ok(res, 200, { user: publicUser(req.apiUser) });
});

// ---- Quên mật khẩu ----
router.post('/forgot-password', apiForgotPasswordLimiter, async (req, res) => {
  const email = security.normalizeEmail(req.body && req.body.email);
  if (!security.isValidEmail(email)) {
    return fail(res, 400, 'VALIDATION_ERROR', 'Email không hợp lệ.');
  }

  const user = await prisma.user.findUnique({ where: { email } });
  if (user) {
    // Link trỏ tới trang đặt lại mật khẩu của web CSR; chỉ POST mới tiêu thụ token.
    await authService.issuePasswordReset(user, (token) => `${clientBaseUrl(req)}/spa/reset-password/${token}`);
  }

  return ok(res, 202, { message: authService.GENERIC_FORGOT_MESSAGE });
});

// Mở trang đặt lại mật khẩu: chỉ kiểm tra token, KHÔNG tiêu thụ.
router.get('/reset-password/:token', async (req, res) => {
  const record = await authService.loadResetToken(req.params.token);
  if (!record) {
    return fail(res, 400, 'INVALID_RESET_TOKEN', 'Liên kết không hợp lệ hoặc đã hết hạn.');
  }
  return ok(res, 200, { message: 'Liên kết hợp lệ.' });
});

router.post('/reset-password/:token', apiResetPasswordLimiter, async (req, res) => {
  const password = String((req.body && req.body.password) || '');
  const confirmPassword = req.body && req.body.confirmPassword !== undefined ? String(req.body.confirmPassword) : password;
  const fields = [];
  const passwordError = security.validatePassword(password);
  if (passwordError) fields.push({ field: 'password', message: passwordError });
  if (password !== confirmPassword) fields.push({ field: 'confirmPassword', message: 'Mật khẩu nhập lại không khớp.' });
  if (fields.length > 0) {
    return fail(res, 400, 'VALIDATION_ERROR', fields[0].message, { fields });
  }

  const record = await authService.loadResetToken(req.params.token);
  if (!record) {
    return fail(res, 400, 'INVALID_RESET_TOKEN', 'Liên kết không hợp lệ hoặc đã hết hạn.');
  }

  const passwordHash = await security.hashPassword(password);
  await authService.consumePasswordReset(record, passwordHash);

  // Không trả accessToken: người dùng phải đăng nhập lại bằng mật khẩu mới.
  return ok(res, 200, { message: 'Đặt lại mật khẩu thành công. Vui lòng đăng nhập bằng mật khẩu mới.' });
});

module.exports = router;
