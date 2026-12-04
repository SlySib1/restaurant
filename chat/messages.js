const { ChatInputError, isRoomSlug, normalizeDisplayName, sanitizeBody } = require('./content');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function serializeMessage(message) {
  return {
    id: message.id,
    room_slug: message.roomSlug,
    client_msg_id: message.clientMsgId,
    sender_name: message.senderName,
    body_sanitized: message.bodySanitized,
    attachment_id: message.attachmentId,
    attachment_url: message.attachmentId ? `/media/chat/${message.attachmentId}.webp` : null,
    created_at: message.createdAt.toISOString()
  };
}

function messageMatches(message, input) {
  return message.roomSlug === input.roomSlug &&
    message.senderName === input.senderName &&
    message.bodySanitized === input.bodySanitized &&
    message.attachmentId === input.attachmentId;
}

async function createChatMessage(prisma, rawInput) {
  const input = {
    roomSlug: rawInput.room_slug ?? rawInput.roomSlug,
    clientMsgId: rawInput.client_msg_id ?? rawInput.clientMsgId,
    senderName: rawInput.sender_name ?? rawInput.senderName,
    body: rawInput.body ?? rawInput.body_sanitized,
    attachmentId: rawInput.attachment_id ?? rawInput.attachmentId ?? null
  };

  if (!isRoomSlug(input.roomSlug)) {
    throw new ChatInputError(400, 'INVALID_ROOM', 'Phòng chat không hợp lệ.');
  }
  if (typeof input.clientMsgId !== 'string' || !UUID_PATTERN.test(input.clientMsgId)) {
    throw new ChatInputError(400, 'INVALID_MESSAGE_ID', 'Mã tin nhắn không hợp lệ.');
  }
  if (input.attachmentId !== null &&
      (typeof input.attachmentId !== 'string' || !UUID_PATTERN.test(input.attachmentId))) {
    throw new ChatInputError(400, 'INVALID_ATTACHMENT', 'Ảnh đính kèm không hợp lệ.');
  }

  const body = sanitizeBody(input.body);
  const message = {
    roomSlug: input.roomSlug,
    clientMsgId: input.clientMsgId,
    senderName: normalizeDisplayName(input.senderName),
    bodySanitized: body.html,
    attachmentId: input.attachmentId
  };
  if (!body.textLength && !message.attachmentId) {
    throw new ChatInputError(400, 'EMPTY_MESSAGE', 'Hãy nhập nội dung hoặc đính kèm ảnh.');
  }

  const findExisting = () => prisma.chatMessage.findUnique({ where: { clientMsgId: message.clientMsgId } });
  const returnExistingOrConflict = (existing) => {
    if (!existing) return null;
    if (!messageMatches(existing, message)) {
      throw new ChatInputError(409, 'IDEMPOTENCY_CONFLICT', 'Mã này đã được dùng cho nội dung khác.');
    }
    return existing;
  };

  const existing = returnExistingOrConflict(await findExisting());
  if (existing) return { message: serializeMessage(existing), created: false };

  try {
    const created = await prisma.$transaction(async (transaction) => {
      if (message.attachmentId) {
        // Ảnh pending chỉ được gắn đúng một lần và chỉ khi còn hạn.
        const attached = await transaction.chatUpload.updateMany({
          where: {
            id: message.attachmentId,
            status: 'PENDING',
            expiresAt: { gt: new Date() }
          },
          data: { status: 'ATTACHED', attachedAt: new Date() }
        });
        if (attached.count !== 1) {
          throw new ChatInputError(409, 'ATTACHMENT_UNAVAILABLE', 'Ảnh tải lên đã hết hạn hoặc đã được sử dụng.');
        }
      }

      // Server ghi xong vào CSDL rồi mới trả về cho lớp WebSocket phát tin.
      return transaction.chatMessage.create({ data: message });
    });
    return { message: serializeMessage(created), created: true };
  } catch (error) {
    if (error.code !== 'P2002') throw error;
    const duplicate = returnExistingOrConflict(await findExisting());
    if (duplicate) return { message: serializeMessage(duplicate), created: false };
    throw error;
  }
}

module.exports = { createChatMessage, serializeMessage };
