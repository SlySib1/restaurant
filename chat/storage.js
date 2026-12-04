const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 20_000_000;
const SUPPORTED_FORMATS = new Set(['jpeg', 'png', 'webp']);

class ChatImageError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function storageRoot() {
  return path.resolve(
    process.env.PHOTO_STORAGE_DIR || path.join(__dirname, '..', 'var', 'photo-storage'),
    'chat'
  );
}

function imagePath(id) {
  if (typeof id !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    throw new Error('ID ảnh chat không hợp lệ.');
  }
  return path.join(storageRoot(), `${id}.webp`);
}

async function storeChatImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new ChatImageError('INVALID_IMAGE', 'Tệp ảnh không hợp lệ.');
  }
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new ChatImageError('FILE_TOO_LARGE', 'Ảnh vượt quá dung lượng tối đa 5 MB.');
  }

  const options = { failOn: 'warning', limitInputPixels: MAX_IMAGE_PIXELS, sequentialRead: true };
  let metadata;
  try {
    metadata = await sharp(buffer, options).metadata();
  } catch {
    throw new ChatImageError('INVALID_IMAGE', 'Tệp không phải ảnh hoàn chỉnh hoặc bị hỏng.');
  }

  if (!SUPPORTED_FORMATS.has(metadata.format)) {
    throw new ChatImageError('UNSUPPORTED_IMAGE', 'Chỉ chấp nhận ảnh JPEG, PNG hoặc WebP.');
  }
  if (!metadata.width || !metadata.height ||
      metadata.width * metadata.height > MAX_IMAGE_PIXELS) {
    throw new ChatImageError('IMAGE_PIXEL_LIMIT', 'Ảnh vượt quá giới hạn 20 triệu pixel.');
  }

  const id = crypto.randomUUID();
  const targetPath = imagePath(id);
  const temporaryPath = path.join(storageRoot(), `.${id}.tmp`);
  await fs.mkdir(storageRoot(), { recursive: true });
  try {
    const result = await sharp(buffer, options)
      .rotate()
      .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 84, effort: 4 })
      .toFile(temporaryPath);
    await fs.rename(temporaryPath, targetPath);
    return {
      id,
      storageKey: `chat/${id}.webp`,
      mimeType: 'image/webp',
      byteSize: result.size,
      width: result.width,
      height: result.height
    };
  } catch (error) {
    await fs.rm(temporaryPath, { force: true });
    throw error;
  }
}

async function deleteChatImage(id) {
  try {
    await fs.unlink(imagePath(id));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function cleanupExpiredChatUploads(prisma) {
  const now = new Date();
  await prisma.chatUpload.updateMany({
    where: { attachedAt: null, cleanupStartedAt: null, expiresAt: { lt: now } },
    data: { cleanupStartedAt: now }
  });
  const pending = await prisma.chatUpload.findMany({
    where: { cleanupStartedAt: { not: null } },
    select: { id: true }
  });

  for (const upload of pending) {
    await deleteChatImage(upload.id);
    await prisma.chatUpload.deleteMany({
      where: { id: upload.id, attachedAt: null, cleanupStartedAt: { not: null } }
    });
  }
}

function startChatUploadCleanup(prisma, logger = console) {
  const run = () => cleanupExpiredChatUploads(prisma)
    .catch((error) => logger.error('Chat upload cleanup failed:', error));
  run();
  const timer = setInterval(run, 60 * 60 * 1000);
  timer.unref();
  return () => clearInterval(timer);
}

module.exports = {
  ChatImageError,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_PIXELS,
  cleanupExpiredChatUploads,
  deleteChatImage,
  imagePath,
  startChatUploadCleanup,
  storeChatImage
};
