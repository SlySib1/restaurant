const express = require('express');
const multer = require('multer');
const { ensureChatRooms } = require('../prisma/chat-rooms');
const { ChatInputError, isRoomSlug } = require('../chat/content');
const { serializeMessage } = require('../chat/messages');
const {
  ChatImageError,
  MAX_IMAGE_BYTES,
  PENDING_UPLOAD_TTL_MS,
  deleteChatImage,
  imagePath,
  storeChatImage
} = require('../chat/storage');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES, files: 1, fields: 0 }
});
const MAX_ID = 2147483647;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function sendData(res, data, status = 200) {
  return res.status(status).json({ ok: true, data });
}

function parseId(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,9})$/.test(value)) return null;
  const id = Number(value);
  return id <= MAX_ID ? id : null;
}

function readPageSize(value) {
  if (value === undefined) return DEFAULT_PAGE_SIZE;
  if (!/^[1-9]\d{0,2}$/.test(value)) return null;
  const size = Number(value);
  return size <= MAX_PAGE_SIZE ? size : null;
}

function uploadErrorResponse(error, res) {
  const tooLarge = error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE';
  const message = tooLarge
    ? 'Ảnh vượt quá dung lượng tối đa 5 MB.'
    : error instanceof multer.MulterError
      ? 'Chỉ được tải lên một ảnh trong mỗi lần.'
      : error.message;
  return res.status(tooLarge ? 413 : 400).json({
    ok: false,
    error: { code: tooLarge ? 'FILE_TOO_LARGE' : 'INVALID_UPLOAD', message }
  });
}

function createChatRouter(prisma) {
  const router = express.Router();

  router.get('/rooms', asyncRoute(async (req, res) => {
    await ensureChatRooms(prisma);
    const rooms = await prisma.chatRoom.findMany({
      orderBy: { slug: 'asc' },
      select: { slug: true, name: true }
    });
    return sendData(res, rooms);
  }));

  router.get('/rooms/:roomSlug/messages', asyncRoute(async (req, res) => {
    const roomSlug = req.params.roomSlug;
    if (!isRoomSlug(roomSlug)) {
      throw new ChatInputError(400, 'INVALID_ROOM', 'Phòng chat không hợp lệ.');
    }

    const afterId = req.query.after_id === undefined ? null : parseId(req.query.after_id);
    const beforeId = req.query.before_id === undefined ? null : parseId(req.query.before_id);
    const limit = readPageSize(req.query.limit);
    if ((req.query.after_id !== undefined && afterId === null) ||
        (req.query.before_id !== undefined && beforeId === null) ||
        (afterId !== null && beforeId !== null) ||
        limit === null) {
      throw new ChatInputError(400, 'INVALID_CURSOR', 'Cursor hoặc giới hạn trang không hợp lệ.');
    }

    const room = await prisma.chatRoom.findUnique({
      where: { slug: roomSlug },
      select: { slug: true }
    });
    if (!room) throw new ChatInputError(404, 'ROOM_NOT_FOUND', 'Không tìm thấy phòng chat.');

    const where = { roomSlug };
    if (afterId !== null) where.id = { gt: afterId };
    else if (beforeId !== null) where.id = { lt: beforeId };

    // after_id: lấy các tin mới hơn theo thứ tự tăng dần để bù tin bị bỏ lỡ.
    // before_id (mặc định): lấy trang mới nhất/older theo thứ tự giảm dần rồi đảo lại.
    const ascending = afterId !== null;
    const rows = await prisma.chatMessage.findMany({
      where,
      orderBy: { id: ascending ? 'asc' : 'desc' },
      take: limit + 1
    });
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit);
    if (!ascending) items.reverse();

    return sendData(res, {
      items: items.map(serializeMessage),
      hasMore
    });
  }));

  router.post('/uploads', (req, res, next) => {
    upload.single('image')(req, res, (error) => {
      if (error) return uploadErrorResponse(error, res);
      if (!req.file) {
        return res.status(400).json({
          ok: false,
          error: { code: 'IMAGE_REQUIRED', message: 'Vui lòng chọn một ảnh.' }
        });
      }

      return storeChatImage(req.file.buffer)
        .then(async (stored) => {
          try {
            // Ảnh mới ở trạng thái pending; chỉ chuyển attached khi gửi tin thành công.
            const record = await prisma.chatUpload.create({
              data: {
                id: stored.id,
                storageKey: stored.storageKey,
                mimeType: stored.mimeType,
                byteSize: stored.byteSize,
                width: stored.width,
                height: stored.height,
                status: 'PENDING',
                expiresAt: new Date(Date.now() + PENDING_UPLOAD_TTL_MS)
              }
            });
            return sendData(res, {
              attachment_id: record.id,
              image_url: `/media/chat/${record.id}.webp`,
              mime_type: record.mimeType,
              byte_size: record.byteSize,
              width: record.width,
              height: record.height,
              expires_at: record.expiresAt.toISOString()
            }, 201);
          } catch (writeError) {
            await deleteChatImage(stored.id);
            throw writeError;
          }
        })
        .catch((imageError) => {
          if (imageError instanceof ChatImageError) {
            return res.status(400).json({
              ok: false,
              error: { code: imageError.code, message: imageError.message }
            });
          }
          return next(imageError);
        });
    });
  });
  return router;
}

function createChatMediaRouter(prisma) {
  const mediaRouter = express.Router();
  mediaRouter.get('/:id.webp', asyncRoute(async (req, res, next) => {
    const id = req.params.id;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
      return res.status(404).end();
    }
    const image = await prisma.chatUpload.findFirst({
      where: { id, status: 'ATTACHED' },
      select: { id: true }
    });
    if (!image) return res.status(404).end();

    res.set({
      'Content-Type': 'image/webp',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff'
    });
    return res.sendFile(imagePath(image.id), (error) => {
      if (error && !res.headersSent) next(error);
    });
  }));
  return mediaRouter;
}

module.exports = { createChatMediaRouter, createChatRouter };
