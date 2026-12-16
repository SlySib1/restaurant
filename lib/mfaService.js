/**
 * Bài 2: nghiệp vụ MFA TOTP dùng chung cho SSR và API.
 *
 * - Thiết lập MFA hai bước: sinh secret tạm (pendingTotpSecret, đã mã hoá) → người dùng
 *   nhập đúng một mã TOTP → mới bật mfaEnabled, lưu secret chính (totpSecret, đã mã hoá)
 *   và phát 10 mã khôi phục (chỉ lưu hash).
 * - Chống dùng lại mã TOTP: mỗi mã gắn với một bước thời gian (lastTotpStep); bước phải
 *   lớn hơn bước đã dùng và được cập nhật nguyên tử để hai request song song không thể
 *   cùng dùng một mã.
 * - Mã khôi phục dùng một lần: đánh dấu usedAt nguyên tử.
 * - Thay/tắt MFA phải xác thực lại bằng mật khẩu + mã TOTP (hoặc mã khôi phục) hiện tại.
 * - Đặt lại mật khẩu KHÔNG tắt MFA (không đụng tới mfaEnabled/totpSecret/RecoveryCode).
 */
const { prisma } = require('./prisma');
const { verifyPassword } = require('./security');
const mfa = require('./mfa');

const MFA_USER_SELECT = {
  id: true,
  name: true,
  email: true,
  role: true,
  chefId: true,
  emailVerifiedAt: true,
  mfaEnabled: true,
  totpSecret: true,
  pendingTotpSecret: true,
  lastTotpStep: true,
  tokenVersion: true
};

function loadMfaUser(userId) {
  return prisma.user.findUnique({ where: { id: userId }, select: MFA_USER_SELECT });
}

function lastStepOf(user) {
  if (user.lastTotpStep === null || user.lastTotpStep === undefined) return null;
  try {
    return BigInt(user.lastTotpStep);
  } catch (error) {
    return null;
  }
}

async function startSetup(userId) {
  const user = await loadMfaUser(userId);
  if (!user) return { ok: false, reason: 'no_user' };
  if (user.mfaEnabled) return { ok: false, reason: 'already_enabled' };
  const secret = mfa.generateTotpSecret();
  await prisma.user.update({
    where: { id: userId },
    data: { pendingTotpSecret: mfa.encryptSecret(secret) }
  });
  return { ok: true, secret, otpauthUrl: mfa.otpauthUrl(secret, user.email) };
}

async function getPendingSetup(userId) {
  const user = await loadMfaUser(userId);
  if (!user || user.mfaEnabled || !user.pendingTotpSecret) return null;
  const secret = mfa.decryptSecret(user.pendingTotpSecret);
  if (!secret) return null;
  return { secret, otpauthUrl: mfa.otpauthUrl(secret, user.email) };
}

// Bật MFA: chỉ thành công khi mã nhập vào khớp secret đang chờ.
async function enableMfa(userId, token) {
  const user = await loadMfaUser(userId);
  if (!user) return { ok: false, reason: 'no_user' };
  if (user.mfaEnabled) return { ok: false, reason: 'already_enabled' };
  const pending = user.pendingTotpSecret ? mfa.decryptSecret(user.pendingTotpSecret) : null;
  if (!pending) return { ok: false, reason: 'no_pending' };

  const verified = mfa.verifyTotp(pending, token);
  if (!verified.ok) return { ok: false, reason: 'invalid' };

  const codes = mfa.generateRecoveryCodes();
  const now = new Date();
  await prisma.$transaction([
    prisma.user.update({
      where: { id: userId },
      data: {
        mfaEnabled: true,
        totpSecret: mfa.encryptSecret(pending),
        pendingTotpSecret: null,
        lastTotpStep: BigInt(verified.step)
      }
    }),
    prisma.recoveryCode.updateMany({ where: { userId, usedAt: null }, data: { usedAt: now } }),
    prisma.recoveryCode.createMany({
      data: codes.map((code) => ({ userId, codeHash: mfa.hashRecoveryCode(code) }))
    })
  ]);
  return { ok: true, codes };
}

async function verifyRecoveryCode(userId, raw) {
  const normalized = mfa.normalizeRecoveryCode(raw);
  if (normalized.length !== mfa.RECOVERY_CODE_LENGTH) return { ok: false, reason: 'invalid' };
  const codeHash = mfa.hashRecoveryCode(raw);
  const record = await prisma.recoveryCode.findUnique({ where: { codeHash } });
  if (!record || record.userId !== userId) return { ok: false, reason: 'invalid' };
  if (record.usedAt) return { ok: false, reason: 'replayed' };
  const consumed = await prisma.recoveryCode.updateMany({
    where: { id: record.id, usedAt: null },
    data: { usedAt: new Date() }
  });
  if (consumed.count === 0) return { ok: false, reason: 'replayed' };
  return { ok: true };
}

// Xác thực yếu tố thứ hai khi đăng nhập (mã TOTP hoặc mã khôi phục).
async function verifySecondFactor(user, { code, recoveryCode } = {}) {
  const hasRecovery = recoveryCode !== undefined && recoveryCode !== null && String(recoveryCode).trim() !== '';
  if (hasRecovery) return verifyRecoveryCode(user.id, recoveryCode);

  const hasCode = code !== undefined && code !== null && String(code).trim() !== '';
  if (!hasCode) return { ok: false, reason: 'empty' };
  if (!user.mfaEnabled || !user.totpSecret) return { ok: false, reason: 'not_enabled' };

  // Ô mã dùng chung: nếu không phải 6 chữ số mà có độ dài mã khôi phục thì thử mã khôi phục.
  const compact = String(code).replace(/\s+/g, '');
  if (!/^\d{6}$/.test(compact)) {
    if (mfa.normalizeRecoveryCode(code).length === mfa.RECOVERY_CODE_LENGTH) {
      return verifyRecoveryCode(user.id, code);
    }
    return { ok: false, reason: 'invalid' };
  }

  const secret = mfa.decryptSecret(user.totpSecret);
  if (!secret) return { ok: false, reason: 'invalid' };

  const verified = mfa.verifyTotp(secret, compact);
  if (!verified.ok) return { ok: false, reason: 'invalid' };

  const step = BigInt(verified.step);
  const last = lastStepOf(user);
  if (last !== null && step <= last) return { ok: false, reason: 'replayed' };

  // Cập nhật nguyên tử: chỉ thắng nếu bước trong DB vẫn nhỏ hơn bước của mã này.
  const consumed = await prisma.user.updateMany({
    where: {
      id: user.id,
      OR: [{ lastTotpStep: null }, { lastTotpStep: { lt: step } }]
    },
    data: { lastTotpStep: step }
  });
  if (consumed.count === 0) return { ok: false, reason: 'replayed' };
  return { ok: true };
}

// Xác thực lại trước thao tác nhạy cảm (tắt MFA / tạo lại mã khôi phục):
// bắt buộc đúng mật khẩu VÀ đúng mã TOTP (hoặc mã khôi phục) hiện tại.
async function confirmFactor(userId, { password, code, recoveryCode }) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { ...MFA_USER_SELECT, passwordHash: true }
  });
  if (!user) return { ok: false, reason: 'no_user' };
  const passwordOk = await verifyPassword(String(password || ''), user.passwordHash);
  if (!passwordOk) return { ok: false, reason: 'invalid_password' };
  if (!user.mfaEnabled) return { ok: false, reason: 'not_enabled' };
  const factor = await verifySecondFactor(user, { code, recoveryCode });
  if (!factor.ok) return { ok: false, reason: factor.reason };
  return { ok: true };
}

async function disableMfa(userId) {
  await prisma.$transaction([
    prisma.user.update({
      where: { id: userId },
      data: { mfaEnabled: false, totpSecret: null, pendingTotpSecret: null, lastTotpStep: null }
    }),
    prisma.recoveryCode.updateMany({
      where: { userId, usedAt: null },
      data: { usedAt: new Date() }
    })
  ]);
}

async function regenerateRecoveryCodes(userId) {
  const codes = mfa.generateRecoveryCodes();
  const now = new Date();
  await prisma.$transaction([
    prisma.recoveryCode.updateMany({ where: { userId, usedAt: null }, data: { usedAt: now } }),
    prisma.recoveryCode.createMany({
      data: codes.map((code) => ({ userId, codeHash: mfa.hashRecoveryCode(code) }))
    })
  ]);
  return codes;
}

function remainingRecoveryCodes(userId) {
  return prisma.recoveryCode.count({ where: { userId, usedAt: null } });
}

module.exports = {
  MFA_USER_SELECT,
  loadMfaUser,
  startSetup,
  getPendingSetup,
  enableMfa,
  verifySecondFactor,
  confirmFactor,
  disableMfa,
  regenerateRecoveryCodes,
  remainingRecoveryCodes
};
