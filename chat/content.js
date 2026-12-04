const MAX_MESSAGE_CHARACTERS = 10000;
const MAX_DELTA_OPERATIONS = 1000;

class ChatInputError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function safeLink(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function appendOperation(ops, insert, attributes) {
  const previous = ops[ops.length - 1];
  if (previous && JSON.stringify(previous.attributes || {}) === JSON.stringify(attributes || {})) {
    previous.insert += insert;
    return;
  }
  const operation = { insert };
  if (attributes && Object.keys(attributes).length) operation.attributes = attributes;
  ops.push(operation);
}

function sanitizeDelta(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.ops) ||
      value.ops.length > MAX_DELTA_OPERATIONS) {
    throw new ChatInputError(400, 'INVALID_MESSAGE', 'Định dạng nội dung tin nhắn không hợp lệ.');
  }

  const ops = [];
  let characterCount = 0;
  for (const operation of value.ops) {
    if (!operation || typeof operation !== 'object' || typeof operation.insert !== 'string') {
      throw new ChatInputError(400, 'INVALID_MESSAGE', 'Chỉ chấp nhận nội dung văn bản.');
    }

    const attributes = operation.attributes && typeof operation.attributes === 'object'
      ? operation.attributes
      : {};
    for (const character of Array.from(operation.insert)) {
      characterCount += 1;
      if (characterCount > MAX_MESSAGE_CHARACTERS) {
        throw new ChatInputError(400, 'MESSAGE_TOO_LONG', 'Tin nhắn không được vượt quá 10.000 ký tự.');
      }

      const safeAttributes = {};
      if (character !== '\n') {
        if (attributes.bold === true) safeAttributes.bold = true;
        if (attributes.italic === true) safeAttributes.italic = true;
        const link = safeLink(attributes.link);
        if (link) safeAttributes.link = link;
      } else if (attributes.list === 'bullet' || attributes.list === 'ordered') {
        safeAttributes.list = attributes.list;
      }
      appendOperation(ops, character, safeAttributes);
    }
  }

  if (!characterCount || !ops[ops.length - 1].insert.endsWith('\n')) {
    characterCount += 1;
    if (characterCount > MAX_MESSAGE_CHARACTERS) {
      throw new ChatInputError(400, 'MESSAGE_TOO_LONG', 'Tin nhắn không được vượt quá 10.000 ký tự.');
    }
    appendOperation(ops, '\n', {});
  }

  return { ops };
}

function normalizeDisplayName(value) {
  if (typeof value !== 'string') {
    throw new ChatInputError(400, 'INVALID_DISPLAY_NAME', 'Vui lòng nhập tên hiển thị.');
  }
  const name = value.normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!name || Array.from(name).length > 40) {
    throw new ChatInputError(400, 'INVALID_DISPLAY_NAME', 'Tên hiển thị phải có từ 1 đến 40 ký tự.');
  }
  return name;
}

function hasVisibleText(delta) {
  return delta.ops.some((operation) => operation.insert.replace(/\s/g, '').length > 0);
}

module.exports = {
  ChatInputError,
  hasVisibleText,
  normalizeDisplayName,
  safeLink,
  sanitizeDelta
};
