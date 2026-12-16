// Hợp đồng JSON thống nhất cho API:
//   thành công: { ok: true, ...dữ liệu }
//   lỗi      : { ok: false, error: 'MÃ_LỖI', message: '...' }

function ok(res, status, payload = {}) {
  return res.status(status).json({ ok: true, ...payload });
}

function fail(res, status, error, message, extra = {}) {
  return res.status(status).json({ ok: false, error, message, ...extra });
}

function parsePagination(query, { defaultLimit = 6, maxLimit = 50 } = {}) {
  const pageRaw = Number.parseInt(query && query.page, 10);
  const limitRaw = Number.parseInt(query && query.limit, 10);
  const page = Number.isFinite(pageRaw) && pageRaw > 0 ? pageRaw : 1;
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, maxLimit) : defaultLimit;
  return { page, limit, skip: (page - 1) * limit };
}

function parsePositiveInt(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 && Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value.trim())) {
    const id = Number(value.trim());
    return Number.isSafeInteger(id) ? id : null;
  }
  return null;
}

function parseIdArray(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const ids = [];
  for (const item of value) {
    const id = parsePositiveInt(item);
    if (!id) return null;
    ids.push(id);
  }
  return [...new Set(ids)];
}

function isValidImageUrl(value) {
  return typeof value === 'string' && value.length <= 500 && /^(https?:\/\/|\/(?!\/))/.test(value);
}

function maskEmail(value) {
  const email = String(value || '');
  const [localPart, domain] = email.split('@');
  if (!domain) return email;
  const visible = localPart.slice(0, 1);
  return `${visible}${'*'.repeat(Math.max(localPart.length - 1, 2))}@${domain}`;
}

module.exports = {
  ok,
  fail,
  parsePagination,
  parsePositiveInt,
  parseIdArray,
  isValidImageUrl,
  maskEmail
};
