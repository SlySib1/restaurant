const { isDeepStrictEqual } = require('node:util');
const { ChatInputError, hasVisibleText, normalizeDisplayName, sanitizeDelta } = require('./content');

function serializeMessage(message) {
  return {
    id: message.id,
    roomId: message.roomId,
    sequence: message.sequence.toString(),
    clientMessageId: message.clientMessageId,
    senderName: message.senderName,
    content: message.content,
    imageUrl: message.imageUploadId ? `/media/chat/${message.imageUploadId}.webp` : null,
    createdAt: message.createdAt.toISOString()
  };
}

function messageMatches(message, senderName, content, imageUploadId) {
  return message.senderName === senderName &&
    isDeepStrictEqual(message.content, content) &&
    message.imageUploadId === imageUploadId;
}

async function createChatMessage(prisma, rawInput) {
  const senderName = normalizeDisplayName(rawInput.senderName);
  const content = sanitizeDelta(rawInput.content);
  const clientMessageId = rawInput.clientMessageId;
  const imageUploadId = rawInput.imageUploadId || null;

  if (typeof clientMessageId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientMessageId)) {
    throw new ChatInputError(400, 'INVALID_MESSAGE_ID', 'Mã tin nhắn không hợp lệ.');
  }
  if (!hasVisibleText(content) && !imageUploadId) {
    throw new ChatInputError(400, 'EMPTY_MESSAGE', 'Hãy nhập nội dung hoặc đính kèm ảnh.');
  }

  const where = { roomId_clientMessageId: { roomId: rawInput.roomId, clientMessageId } };
  const findExisting = () => prisma.chatMessage.findUnique({
    where,
    include: { imageUpload: { select: { id: true } } }
  });
  const returnExistingOrConflict = async (existing) => {
    if (!existing) return null;
    if (!messageMatches(existing, senderName, content, imageUploadId)) {
      throw new ChatInputError(409, 'IDEMPOTENCY_CONFLICT', 'Mã này đã được dùng cho nội dung khác.');
    }
    return existing;
  };

  const existing = await returnExistingOrConflict(await findExisting());
  if (existing) return { message: serializeMessage(existing), created: false };

  try {
    const message = await prisma.$transaction(async (transaction) => {
      if (imageUploadId) {
        const attached = await transaction.chatUpload.updateMany({
          where: {
            id: imageUploadId,
            attachedAt: null,
            cleanupStartedAt: null,
            expiresAt: { gt: new Date() }
          },
          data: { attachedAt: new Date() }
        });
        if (attached.count !== 1) {
          throw new ChatInputError(409, 'IMAGE_UPLOAD_UNAVAILABLE', 'Ảnh tải lên đã hết hạn hoặc đã được sử dụng.');
        }
      }

      const room = await transaction.chatRoom.update({
        where: { id: rawInput.roomId },
        data: { lastSequence: { increment: 1 } },
        select: { lastSequence: true }
      });

      return transaction.chatMessage.create({
        data: {
          roomId: rawInput.roomId,
          sequence: room.lastSequence,
          clientMessageId,
          senderName,
          content,
          imageUploadId
        },
        include: { imageUpload: { select: { id: true } } }
      });
    });
    return { message: serializeMessage(message), created: true };
  } catch (error) {
    if (error.code === 'P2002' || error.code === 'IMAGE_UPLOAD_UNAVAILABLE') {
      const duplicate = await returnExistingOrConflict(await findExisting());
      if (duplicate) return { message: serializeMessage(duplicate), created: false };
    }
    throw error;
  }
}

module.exports = { createChatMessage, serializeMessage };
