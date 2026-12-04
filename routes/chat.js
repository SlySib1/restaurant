const express = require('express');
const multer = require('multer');
const { ensureChatRooms } = require('../prisma/chat-rooms');
const { ChatInputError } = require('../chat/content');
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
const MAX_SEQUENCE = 9223372036854775807n;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function sendData(res, data, status = 200) {
  return res.status(status).json({ ok: true, data });
}

function parseSequence(value, fallback = null) {
  if (value === undefined || value === null || value === '') return fallback;
  if (!/^(0|[1-9]\d{0,18})$/.test(value)) return null;
  const sequence = BigInt(value);
  return sequence <= MAX_SEQUENCE ? sequence : null;
}

function validRoomId(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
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
      select: { id: true, slug: true, name: true, lastSequence: true }
    });
    return sendData(res, rooms.map((room) => ({
      ...room,
      lastSequence: room.lastSequence.toString()
    })));
  }));

  router.get('/rooms/:roomId/messages', asyncRoute(async (req, res) => {
    if (!validRoomId(req.params.roomId)) {
      throw new ChatInputError(400, 'INVALID_ROOM', 'Phòng chat không hợp lệ.');
    }

    const after = parseSequence(req.query.after);
    const before = parseSequence(req.query.before);
    const through = parseSequence(req.query.through);
    const limit = readPageSize(req.query.limit);
    if ((req.query.after !== undefined && after === null) ||
        (req.query.before !== undefined && before === null) ||
        (req.query.through !== undefined && through === null) ||
        (req.query.after !== undefined && req.query.before !== undefined) ||
        (req.query.through !== undefined && req.query.after === undefined) ||
        (after !== null && through !== null && through < after) ||
        limit === null) {
      throw new ChatInputError(400, 'INVALID_CURSOR', 'Cursor hoặc giới hạn trang không hợp lệ.');
    }

    const room = await prisma.chatRoom.findUnique({
      where: { id: req.params.roomId },
      select: { id: true }
    });
    if (!room) throw new ChatInputError(404, 'ROOM_NOT_FOUND', 'Không tìm thấy phòng chat.');

    const where = { roomId: room.id };
    if (after !== null) {
      where.sequence = { gt: after };
      if (through !== null) where.sequence.lte = through;
    } else if (before !== null) {
      where.sequence = { lt: before };
    }

    const order = after !== null ? 'asc' : 'desc';
    const rows = await prisma.chatMessage.findMany({
      where,
      orderBy: { sequence: order },
      take: limit + 1,
      include: { imageUpload: { select: { id: true } } }
    });
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit);
    if (order === 'desc') items.reverse();

    return sendData(res, {
      items: items.map(serializeMessage),
      hasMore,
      nextCursor: items.length ? items[items.length - 1].sequence.toString() : null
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
            const record = await prisma.chatUpload.create({
              data: {
                id: stored.id,
                storageKey: stored.storageKey,
                mimeType: stored.mimeType,
                byteSize: stored.byteSize,
                width: stored.width,
                height: stored.height,
                expiresAt: new Date(Date.now() + PENDING_UPLOAD_TTL_MS)
              }
            });
            return sendData(res, {
              id: record.id,
              imageUrl: `/media/chat/${record.id}.webp`,
              mimeType: record.mimeType,
              byteSize: record.byteSize,
              width: record.width,
              height: record.height,
              expiresAt: record.expiresAt.toISOString()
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
    if (!validRoomId(id)) return res.status(404).end();
    const image = await prisma.chatUpload.findFirst({
      where: { id, attachedAt: { not: null } },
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
