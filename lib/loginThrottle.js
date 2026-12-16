const { prisma } = require('./prisma');

// Bộ đếm đăng nhập sai dùng chung cho SSR và API.
// - Từ CAPTCHA_THRESHOLD lần sai liên tiếp: bắt buộc nhập CAPTCHA.
// - Từ LOCK_THRESHOLD lần sai liên tiếp: khoá tạm LOCK_MINUTES phút.
const CAPTCHA_THRESHOLD = 3;
const LOCK_THRESHOLD = 5;
const LOCK_MINUTES = 15;
const LOCK_MS = LOCK_MINUTES * 60 * 1000;

function idle() {
  return { failedCount: 0, captchaRequired: false, locked: false, retryAfterSeconds: 0 };
}

async function getLoginThrottle(email) {
  const key = String(email || '').trim().toLowerCase();
  if (!key) return idle();
  const row = await prisma.loginAttempt.findUnique({ where: { email: key } });
  if (!row) return idle();

  const now = Date.now();
  if (row.lockedUntil) {
    if (row.lockedUntil.getTime() > now) {
      return {
        failedCount: row.failedCount,
        captchaRequired: true,
        locked: true,
        retryAfterSeconds: Math.ceil((row.lockedUntil.getTime() - now) / 1000)
      };
    }
    // Khoá đã hết hạn: vẫn bắt buộc CAPTCHA cho lần thử tiếp theo.
    const failedCount = CAPTCHA_THRESHOLD;
    await prisma.loginAttempt.update({
      where: { email: key },
      data: { failedCount, lockedUntil: null }
    });
    return { failedCount, captchaRequired: true, locked: false, retryAfterSeconds: 0 };
  }

  return {
    failedCount: row.failedCount,
    captchaRequired: row.failedCount >= CAPTCHA_THRESHOLD,
    locked: false,
    retryAfterSeconds: 0
  };
}

async function recordLoginFailure(email) {
  const key = String(email || '').trim().toLowerCase() || '(empty)';
  const now = Date.now();
  const row = await prisma.loginAttempt.findUnique({ where: { email: key } });
  let failedCount = 1;

  if (row) {
    if (row.lockedUntil && row.lockedUntil.getTime() > now) {
      return getLoginThrottle(key);
    }
    // Lock cũ đã hết hạn: tiếp tục đếm từ ngưỡng CAPTCHA để lần sai kế tiếp khoá lại.
    const base = row.lockedUntil ? CAPTCHA_THRESHOLD : row.failedCount;
    failedCount = base + 1;
  }

  const lockedUntil = failedCount >= LOCK_THRESHOLD ? new Date(now + LOCK_MS) : null;
  await prisma.loginAttempt.upsert({
    where: { email: key },
    create: { email: key, failedCount, lastFailedAt: new Date(now), lockedUntil },
    update: { failedCount, lastFailedAt: new Date(now), lockedUntil }
  });

  return getLoginThrottle(key);
}

// Khoá tạm ngay lập tức (dùng khi phát hiện dùng lại mã TOTP / mã khôi phục đã dùng).
async function lockLoginFailures(email) {
  const key = String(email || '').trim().toLowerCase() || '(empty)';
  const now = Date.now();
  const lockedUntil = new Date(now + LOCK_MS);
  await prisma.loginAttempt.upsert({
    where: { email: key },
    create: { email: key, failedCount: LOCK_THRESHOLD, lastFailedAt: new Date(now), lockedUntil },
    update: { failedCount: LOCK_THRESHOLD, lastFailedAt: new Date(now), lockedUntil }
  });
  return getLoginThrottle(key);
}

async function clearLoginFailures(email) {
  const key = String(email || '').trim().toLowerCase();
  if (!key) return;
  await prisma.loginAttempt.deleteMany({ where: { email: key } });
}

module.exports = {
  CAPTCHA_THRESHOLD,
  LOCK_THRESHOLD,
  LOCK_MINUTES,
  getLoginThrottle,
  recordLoginFailure,
  lockLoginFailures,
  clearLoginFailures
};
