const sanitizeHtml = require('sanitize-html');

const MAX_MESSAGE_CHARACTERS = 10000;
const MAX_MESSAGE_HTML = 60000;
const ROOM_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// Chỉ cho phép các thẻ mà trình soạn thảo hỗ trợ: đoạn văn, in đậm, in nghiêng,
// danh sách và liên kết. Mọi thẻ khác bị loại bỏ (nội dung văn bản vẫn được giữ).
const SANITIZE_OPTIONS = {
  allowedTags: ['p', 'br', 'strong', 'b', 'em', 'i', 'ul', 'ol', 'li', 'a'],
  allowedAttributes: { a: ['href', 'rel', 'target'] },
  allowedSchemes: ['http', 'https'],
  allowProtocolRelative: false,
  disallowedTagsMode: 'discard',
  transformTags: {
    b: 'strong',
    i: 'em',
    a: (tagName, attributes) => {
      const href = typeof attributes.href === 'string' ? attributes.href.trim() : '';
      // Liên kết chỉ an toàn khi là http(s) tuyệt đối; còn lại giữ văn bản, bỏ thẻ.
      if (!/^https?:\/\/[^\s]+$/i.test(href)) return { tagName: 'a', attribs: {} };
      return {
        tagName: 'a',
        attribs: { href, rel: 'noopener noreferrer', target: '_blank' }
      };
    }
  }
};

const ENTITIES = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': ' '
};

class ChatInputError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function decodeEntities(value) {
  return value.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity]);
}

function isRoomSlug(value) {
  return typeof value === 'string' && value.length <= 64 && ROOM_SLUG_PATTERN.test(value);
}

function sanitizeBody(value) {
  if (value === undefined || value === null) return { html: '', textLength: 0 };
  if (typeof value !== 'string') {
    throw new ChatInputError(400, 'INVALID_MESSAGE', 'Chỉ chấp nhận nội dung văn bản.');
  }
  if (value.length > MAX_MESSAGE_HTML) {
    throw new ChatInputError(400, 'MESSAGE_TOO_LONG', 'Nội dung tin nhắn quá dài.');
  }

  // Luôn làm sạch lại ở server: không tin HTML do trình duyệt gửi lên.
  const html = sanitizeHtml(value, SANITIZE_OPTIONS).trim();
  const text = decodeEntities(html.replace(/<[^>]*>/g, ' '))
    .replace(/[\s\u00a0]+/g, ' ')
    .trim();
  const textLength = Array.from(text).length;
  if (textLength > MAX_MESSAGE_CHARACTERS) {
    throw new ChatInputError(400, 'MESSAGE_TOO_LONG', 'Tin nhắn không được vượt quá 10.000 ký tự.');
  }
  return { html, textLength };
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

module.exports = {
  ChatInputError,
  MAX_MESSAGE_CHARACTERS,
  isRoomSlug,
  normalizeDisplayName,
  sanitizeBody
};
