const nodemailer = require('nodemailer');
const { AuthError } = require('./errors');

let cachedTransport;

function getTransport() {
  if (cachedTransport) return cachedTransport;
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 587);
  const from = process.env.SMTP_FROM;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || !from) {
    throw new AuthError(503, 'EMAIL_NOT_CONFIGURED', 'Dịch vụ email chưa được cấu hình đầy đủ.');
  }
  const auth = process.env.SMTP_USER || process.env.SMTP_PASSWORD
    ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD }
    : undefined;
  if (auth && (!auth.user || !auth.pass)) {
    throw new AuthError(503, 'EMAIL_NOT_CONFIGURED', 'Thông tin đăng nhập SMTP chưa đầy đủ.');
  }
  cachedTransport = nodemailer.createTransport({
    host,
    port,
    secure: process.env.SMTP_SECURE === 'true',
    auth
  });
  return cachedTransport;
}

async function sendAccountLink({ to, subject, text }) {
  try {
    await getTransport().sendMail({ from: process.env.SMTP_FROM, to, subject, text });
  } catch (error) {
    console.error('Không thể gửi email xác thực tài khoản:', error);
    if (error instanceof AuthError) throw error;
    throw new AuthError(503, 'EMAIL_DELIVERY_FAILED', 'Không gửi được email; vui lòng thử lại sau.');
  }
}

module.exports = { sendAccountLink };
