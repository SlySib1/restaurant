/**
 * Bài 2: MFA TOTP (RFC 6238) và mã khôi phục.
 *
 * - Sinh/kiểm tra mã TOTP bằng thư viện chuẩn `otplib` (6 chữ số, bước 30 giây,
 *   chấp nhận lệch ±1 bước), không tự viết thuật toán mật mã.
 * - Secret TOTP trong database luôn được mã hoá AES-256-GCM (không lưu dạng thô).
 * - Mã khôi phục sinh ngẫu nhiên bằng crypto, chỉ lưu hash SHA-256.
 */
const crypto = require('crypto');
const { authenticator } = require('otplib');
const { sha256 } = require('./security');

const STEP_SECONDS = 30;
const TOTP_DIGITS = 6;
const TOTP_WINDOW = 1;
const MFA_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const RECOVERY_CODE_COUNT = 10;
const RECOVERY_CODE_LENGTH = 12;
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

let cachedKey = null;

function issuer() {
  return String(process.env.MFA_ISSUER || 'Bếp Nhà').trim() || 'Bếp Nhà';
}

// Khoá mã hoá secret: lấy từ MFA_ENCRYPTION_KEY (hoặc SESSION_SECRET nếu chưa đặt),
// trộn bằng scrypt với salt cố định để ra khoá 32 byte cho AES-256-GCM.
function encryptionKey() {
  if (cachedKey) return cachedKey;
  const material = String(process.env.MFA_ENCRYPTION_KEY || process.env.SESSION_SECRET || '').trim();
  if (material.length >= 32) {
    cachedKey = crypto.scryptSync(material, 'bepnha-mfa-secret-v1', 32);
    return cachedKey;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Thiếu MFA_ENCRYPTION_KEY (hoặc SESSION_SECRET) tối thiểu 32 ký tự để mã hoá TOTP secret.');
  }
  cachedKey = crypto.scryptSync(crypto.randomBytes(32).toString('hex'), 'bepnha-mfa-secret-v1', 32);
  console.warn('[cảnh báo] Chưa có MFA_ENCRYPTION_KEY — dùng khóa tạm cho môi trường phát triển.');
  return cachedKey;
}

function encryptSecret(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['enc', 'v1', iv.toString('base64url'), tag.toString('base64url'), ciphertext.toString('base64url')].join(':');
}

function decryptSecret(stored) {
  if (typeof stored !== 'string') return null;
  const parts = stored.split(':');
  if (parts.length !== 5 || parts[0] !== 'enc' || parts[1] !== 'v1') return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(parts[2], 'base64url'));
    decipher.setAuthTag(Buffer.from(parts[3], 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(parts[4], 'base64url')), decipher.final()]).toString('utf8');
  } catch (error) {
    return null;
  }
}

function generateTotpSecret() {
  // 20 byte = 160 bit entropy, trả về chuỗi base32 theo chuẩn cho ứng dụng authenticator.
  return authenticator.generateSecret(20);
}

function otpauthUrl(secret, accountName) {
  return authenticator.keyuri(accountName, issuer(), secret);
}

function currentStep(now = Date.now()) {
  return Math.floor(now / 1000 / STEP_SECONDS);
}

// Kiểm tra mã TOTP và trả về bước thời gian đã khớp (dùng chống dùng lại mã).
function verifyTotp(secret, token, now = Date.now()) {
  const normalized = String(token || '').replace(/\s+/g, '');
  if (!secret) return { ok: false, reason: 'no_secret' };
  if (!new RegExp(`^\\d{${TOTP_DIGITS}}$`).test(normalized)) return { ok: false, reason: 'format' };
  const client = authenticator.clone({ step: STEP_SECONDS, digits: TOTP_DIGITS, window: TOTP_WINDOW, epoch: now });
  const delta = client.checkDelta(normalized, secret);
  if (delta === null || delta === undefined) return { ok: false, reason: 'mismatch' };
  return { ok: true, step: currentStep(now) + delta };
}

function generateRecoveryCodes(count = RECOVERY_CODE_COUNT) {
  const codes = [];
  for (let index = 0; index < count; index += 1) {
    let raw = '';
    for (let position = 0; position < RECOVERY_CODE_LENGTH; position += 1) {
      raw += RECOVERY_ALPHABET[crypto.randomInt(0, RECOVERY_ALPHABET.length)];
    }
    codes.push(raw.match(/.{1,4}/g).join('-'));
  }
  return codes;
}

function normalizeRecoveryCode(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function hashRecoveryCode(value) {
  return sha256('recovery-code:' + normalizeRecoveryCode(value));
}

module.exports = {
  STEP_SECONDS,
  TOTP_DIGITS,
  TOTP_WINDOW,
  MFA_CHALLENGE_TTL_MS,
  RECOVERY_CODE_COUNT,
  RECOVERY_CODE_LENGTH,
  encryptSecret,
  decryptSecret,
  generateTotpSecret,
  otpauthUrl,
  currentStep,
  verifyTotp,
  generateRecoveryCodes,
  normalizeRecoveryCode,
  hashRecoveryCode
};
