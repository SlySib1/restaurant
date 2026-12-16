/**
 * Nghiệp vụ xác thực dùng chung cho cả SSR (routes/auth.js) và API (routes/api/auth.js).
 * Nhờ vậy hai lớp web dùng cùng một bộ quy tắc: OTP lưu hash, hạn dùng, giới hạn thử sai,
 * liên kết đặt lại mật khẩu một lần, và thu hồi phiên/token khi mật khẩu thay đổi.
 */
const { prisma } = require('./prisma');
const {
  sha256,
  randomOtp,
  randomToken,
  safeEqual,
  OTP_TTL_MS,
  RESET_TOKEN_TTL_MS
} = require('./security');
const { sendVerificationOtp, sendPasswordReset } = require('./mailer');

const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const OTP_MAX_PER_HOUR = 5;
const RESET_TTL_MINUTES = Math.round(RESET_TOKEN_TTL_MS / 60000);
const OTP_TTL_MINUTES = Math.round(OTP_TTL_MS / 60000);

const GENERIC_REGISTER_MESSAGE =
  'Nếu email hợp lệ và chưa được sử dụng, chúng tôi đã gửi mã xác minh. Hãy kiểm tra hộp thư (cả mục Spam).';
const GENERIC_FORGOT_MESSAGE =
  'Nếu email này có tài khoản, chúng tôi đã gửi một liên kết đặt lại mật khẩu. Liên kết chỉ dùng được một lần và sẽ hết hạn sau ít phút.';

// Hash giả để thời gian phản hồi của trang đăng nhập không tiết lộ email có tồn tại hay không.
const TIMING_EQUALIZER_HASH = '$2b$12$9ojQ82EEuwbhSSliUY7MHucNuajLBiFqpzdhdwwKWRx.LnGoqpizy';

// Phát hành OTP mới: mã cũ chưa dùng hết hiệu lực ngay; DB chỉ lưu hash SHA-256.
async function issueVerificationOtp(user) {
  const otp = randomOtp();
  const [, token] = await prisma.$transaction([
    prisma.emailVerificationToken.updateMany({
      where: { userId: user.id, consumedAt: null },
      data: { consumedAt: new Date() }
    }),
    prisma.emailVerificationToken.create({
      data: {
        userId: user.id,
        codeHash: sha256(otp),
        expiresAt: new Date(Date.now() + OTP_TTL_MS)
      }
    })
  ]);

  try {
    await sendVerificationOtp({
      to: user.email,
      name: user.name,
      otp,
      expiresInMinutes: OTP_TTL_MINUTES
    });
  } catch (error) {
    console.error('Không gửi được email xác minh:', error.message);
    try {
      await prisma.emailVerificationToken.update({
        where: { id: token.id },
        data: { consumedAt: new Date() }
      });
    } catch (cleanupError) {
      console.error('Không thể vô hiệu hóa mã xác minh chưa gửi:', cleanupError.message);
    }
    const deliveryError = new Error('Không gửi được email xác minh.');
    deliveryError.name = 'EmailDeliveryError';
    throw deliveryError;
  }
  return otp;
}

// Kiểm tra OTP kích hoạt. Trả về { ok, reason, remainingAttempts }.
// reason: no_user | already_verified | no_token | expired | too_many | mismatch
async function checkActivationOtp(userId, code) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) return { ok: false, reason: 'no_user' };
  if (user.emailVerifiedAt) return { ok: false, reason: 'already_verified' };

  const token = await prisma.emailVerificationToken.findFirst({
    where: { userId: user.id, consumedAt: null },
    orderBy: { createdAt: 'desc' }
  });
  if (!token) return { ok: false, reason: 'no_token' };
  if (token.expiresAt.getTime() < Date.now()) return { ok: false, reason: 'expired' };
  if (token.attempts >= OTP_MAX_ATTEMPTS) return { ok: false, reason: 'too_many' };

  const normalized = String(code || '').replace(/\D/g, '');
  if (!safeEqual(sha256(normalized), token.codeHash)) {
    const updated = await prisma.emailVerificationToken.update({
      where: { id: token.id },
      data: { attempts: { increment: 1 } },
      select: { attempts: true }
    });
    const remainingAttempts = Math.max(OTP_MAX_ATTEMPTS - updated.attempts, 0);
    return { ok: false, reason: 'mismatch', remainingAttempts, tooMany: remainingAttempts === 0 };
  }

  await prisma.$transaction([
    prisma.emailVerificationToken.updateMany({
      where: { id: token.id, consumedAt: null },
      data: { consumedAt: new Date() }
    }),
    prisma.user.update({
      where: { id: user.id },
      data: { emailVerifiedAt: new Date() }
    })
  ]);
  return { ok: true, user };
}

// Gửi lại OTP kích hoạt. Trả về { ok, reason }.
async function resendActivationOtp(user) {
  const latest = await prisma.emailVerificationToken.findFirst({
    where: { userId: user.id, consumedAt: null },
    orderBy: { createdAt: 'desc' }
  });
  const createdInLastHour = await prisma.emailVerificationToken.count({
    where: { userId: user.id, createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) } }
  });

  if (latest && Date.now() - latest.createdAt.getTime() < OTP_RESEND_COOLDOWN_MS) {
    const waitSeconds = Math.ceil((OTP_RESEND_COOLDOWN_MS - (Date.now() - latest.createdAt.getTime())) / 1000);
    return { ok: false, reason: 'cooldown', waitSeconds };
  }
  if (createdInLastHour >= OTP_MAX_PER_HOUR) {
    return { ok: false, reason: 'limit' };
  }
  await issueVerificationOtp(user);
  return { ok: true };
}

// Tạo liên kết đặt lại mật khẩu một lần; email chỉ chứa token gốc, DB lưu hash SHA-256.
async function issuePasswordReset(user, buildResetUrl) {
  const token = randomToken();
  await prisma.$transaction([
    prisma.passwordResetToken.updateMany({
      where: { userId: user.id, usedAt: null },
      data: { usedAt: new Date() }
    }),
    prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash: sha256(token),
        expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS)
      }
    })
  ]);

  const resetUrl = buildResetUrl(token);
  let delivered = true;
  try {
    await sendPasswordReset({
      to: user.email,
      name: user.name,
      resetUrl,
      expiresInMinutes: RESET_TTL_MINUTES
    });
  } catch (error) {
    delivered = false;
    console.error('Không gửi được email đặt lại mật khẩu:', error.message);
  }
  return { token, delivered };
}

async function loadResetToken(token) {
  if (!token || token.length < 20) return null;
  const record = await prisma.passwordResetToken.findUnique({
    where: { tokenHash: sha256(token) },
    include: { user: { select: { id: true, name: true, email: true, emailVerifiedAt: true } } }
  });
  if (!record || record.usedAt || record.expiresAt.getTime() < Date.now()) return null;
  return record;
}

// Đặt lại mật khẩu: tiêu thụ token, đổi hash, thu hồi mọi phiên SSR, refresh token
// và mọi JWT đã cấp trước đó (tokenVersion tăng).
async function consumePasswordReset(record, passwordHash) {
  await prisma.$transaction([
    prisma.user.update({
      where: { id: record.userId },
      data: {
        passwordHash,
        emailVerifiedAt: record.user.emailVerifiedAt || new Date(),
        tokenVersion: { increment: 1 }
      }
    }),
    prisma.passwordResetToken.update({
      where: { id: record.id },
      data: { usedAt: new Date() }
    }),
    prisma.passwordResetToken.updateMany({
      where: { userId: record.userId, usedAt: null },
      data: { usedAt: new Date() }
    }),
    prisma.session.deleteMany({ where: { userId: record.userId } }),
    prisma.refreshToken.updateMany({
      where: { userId: record.userId, revokedAt: null },
      data: { revokedAt: new Date() }
    })
  ]);
}

module.exports = {
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_COOLDOWN_MS,
  OTP_MAX_PER_HOUR,
  RESET_TTL_MINUTES,
  OTP_TTL_MINUTES,
  GENERIC_REGISTER_MESSAGE,
  GENERIC_FORGOT_MESSAGE,
  TIMING_EQUALIZER_HASH,
  issueVerificationOtp,
  checkActivationOtp,
  resendActivationOtp,
  issuePasswordReset,
  loadResetToken,
  consumePasswordReset
};
