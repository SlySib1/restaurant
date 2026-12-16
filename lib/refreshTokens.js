const crypto = require('crypto');
const { prisma } = require('./prisma');
const { sha256 } = require('./security');
const { refreshTtlMs } = require('./jwt');

// Refresh token cho API:
// - Chuỗi ngẫu nhiên 32 byte nằm trong cookie httpOnly, SameSite=Strict, path=/api/auth.
// - Database chỉ lưu hash SHA-256.
// - Mỗi lần làm mới sẽ xoay vòng token; token cũ bị thu hồi.
// - Nếu token đã thu hồi bị dùng lại, thu hồi toàn bộ refresh token của tài khoản.

const REFRESH_COOKIE = 'bepnha.rt';
const REFRESH_COOKIE_PATH = '/api/auth';

function isProduction() {
  return process.env.NODE_ENV === 'production';
}

function hashRefreshToken(raw) {
  return sha256('refresh:' + raw);
}

function readRefreshCookie(req) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== REFRESH_COOKIE) continue;
    try {
      return decodeURIComponent(part.slice(index + 1).trim());
    } catch (error) {
      return null;
    }
  }
  return null;
}

function setRefreshCookie(res, req, { token, maxAge }) {
  res.cookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: isProduction() && process.env.SESSION_COOKIE_SECURE !== 'false',
    path: REFRESH_COOKIE_PATH,
    maxAge
  });
}

function clearRefreshCookie(res) {
  res.clearCookie(REFRESH_COOKIE, {
    httpOnly: true,
    sameSite: 'strict',
    secure: isProduction() && process.env.SESSION_COOKIE_SECURE !== 'false',
    path: REFRESH_COOKIE_PATH
  });
}

async function issueRefreshToken(userId, rememberMe = false) {
  const raw = crypto.randomBytes(32).toString('base64url');
  const maxAge = refreshTtlMs(rememberMe);
  await prisma.refreshToken.create({
    data: {
      userId,
      tokenHash: hashRefreshToken(raw),
      expiresAt: new Date(Date.now() + maxAge)
    }
  });
  return { token: raw, maxAge };
}

async function rotateRefreshToken(raw) {
  if (!raw) return null;
  const record = await prisma.refreshToken.findUnique({
    where: { tokenHash: hashRefreshToken(raw) },
    include: { user: true }
  });
  if (!record) return null;

  if (record.revokedAt) {
    // Dấu hiệu token bị đánh cắp và dùng lại: thu hồi mọi refresh token của tài khoản.
    await prisma.refreshToken.updateMany({
      where: { userId: record.userId, revokedAt: null },
      data: { revokedAt: new Date() }
    });
    return null;
  }
  if (record.expiresAt.getTime() <= Date.now()) return null;
  if (!record.user || !record.user.emailVerifiedAt) return null;

  const nextRaw = crypto.randomBytes(32).toString('base64url');
  const maxAge = refreshTtlMs(false);
  await prisma.$transaction([
    prisma.refreshToken.update({ where: { id: record.id }, data: { revokedAt: new Date() } }),
    prisma.refreshToken.create({
      data: {
        userId: record.userId,
        tokenHash: hashRefreshToken(nextRaw),
        expiresAt: new Date(Date.now() + maxAge)
      }
    })
  ]);
  return { token: nextRaw, maxAge, user: record.user };
}

async function revokeRefreshToken(raw) {
  if (!raw) return;
  await prisma.refreshToken.updateMany({
    where: { tokenHash: hashRefreshToken(raw), revokedAt: null },
    data: { revokedAt: new Date() }
  });
}

module.exports = {
  REFRESH_COOKIE,
  REFRESH_COOKIE_PATH,
  readRefreshCookie,
  setRefreshCookie,
  clearRefreshCookie,
  issueRefreshToken,
  rotateRefreshToken,
  revokeRefreshToken
};
