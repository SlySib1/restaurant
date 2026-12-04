require('dotenv').config({ path: ['.env.local', '.env'] });

const fs = require('node:fs/promises');
const sharp = require('sharp');
const { ensureChatRooms } = require('../prisma/chat-rooms');
const { createChatMessage } = require('../chat/messages');
const {
  PENDING_UPLOAD_TTL_MS,
  deleteChatImage,
  imagePath,
  storeChatImage
} = require('../chat/storage');
const prisma = require('../auth/prisma');

const SENDER_NAME = 'Evidence Demo';
const DEMO_MESSAGES = [
  {
    roomSlug: 'general',
    clientMessageId: 'a0000000-0000-4000-8000-000000000001',
    content: {
      ops: [
        { insert: 'EVIDENCE-DEMO-01 · ' },
        { insert: 'đậm', attributes: { bold: true } },
        { insert: ' và ' },
        { insert: 'nghiêng', attributes: { italic: true } },
        { insert: '\n' },
        { insert: 'Món A\n', attributes: { list: 'bullet' } },
        { insert: 'Món B\n', attributes: { list: 'ordered' } },
        { insert: 'liên kết an toàn', attributes: { link: 'https://example.com' } },
        { insert: '\n' }
      ]
    }
  },
  {
    roomSlug: 'general',
    clientMessageId: 'a0000000-0000-4000-8000-000000000002',
    content: {
      ops: [
        { insert: 'EVIDENCE-DEMO-02 · chuỗi thử XSS: <script>alert("xss")</script>\n' },
        { insert: 'liên kết không an toàn', attributes: { link: 'javascript:alert(1)' } },
        { insert: '\n' }
      ]
    }
  },
  {
    roomSlug: 'kitchen',
    clientMessageId: 'a0000000-0000-4000-8000-000000000004',
    content: {
      ops: [{ insert: 'EVIDENCE-DEMO-04 · chỉ xuất hiện trong phòng kitchen\n' }]
    }
  }
];
const IMAGE_MESSAGE = {
  roomSlug: 'general',
  clientMessageId: 'a0000000-0000-4000-8000-000000000003',
  content: {
    ops: [{ insert: 'EVIDENCE-DEMO-03 · ảnh PNG được server chuẩn hóa thành WebP\n' }]
  }
};

async function getRoomId(slug) {
  const room = await prisma.chatRoom.findUnique({ where: { slug }, select: { id: true } });
  if (!room) throw new Error(`Không tìm thấy phòng chat "${slug}".`);
  return room.id;
}

async function createOrReuseMessage(sample, roomId, imageUploadId = null) {
  const result = await createChatMessage(prisma, {
    roomId,
    clientMessageId: sample.clientMessageId,
    senderName: SENDER_NAME,
    content: sample.content,
    imageUploadId
  });
  return {
    roomSlug: sample.roomSlug,
    sequence: result.message.sequence,
    clientMessageId: sample.clientMessageId,
    created: result.created,
    imageUrl: result.message.imageUrl
  };
}

async function createOrReuseImageMessage(roomId) {
  const where = {
    roomId_clientMessageId: {
      roomId,
      clientMessageId: IMAGE_MESSAGE.clientMessageId
    }
  };
  const existing = await prisma.chatMessage.findUnique({ where });
  if (existing) {
    if (!existing.imageUploadId) {
      throw new Error('Idempotency key của demo ảnh đã được dùng cho tin không có ảnh.');
    }
    return createOrReuseMessage(IMAGE_MESSAGE, roomId, existing.imageUploadId);
  }

  const png = await sharp({
    create: {
      width: 96,
      height: 64,
      channels: 3,
      background: '#276749'
    }
  }).png().toBuffer();
  const stored = await storeChatImage(png);
  const expiresAt = new Date(Date.now() + PENDING_UPLOAD_TTL_MS);
  try {
    await prisma.chatUpload.create({
      data: {
        id: stored.id,
        storageKey: stored.storageKey,
        mimeType: stored.mimeType,
        byteSize: stored.byteSize,
        width: stored.width,
        height: stored.height,
        expiresAt
      }
    });
  } catch (error) {
    await deleteChatImage(stored.id);
    throw error;
  }

  return createOrReuseMessage(IMAGE_MESSAGE, roomId, stored.id);
}

async function main() {
  await ensureChatRooms(prisma);
  const rooms = new Map([
    ['general', await getRoomId('general')],
    ['kitchen', await getRoomId('kitchen')]
  ]);
  const results = [];

  for (const sample of DEMO_MESSAGES) {
    results.push(await createOrReuseMessage(sample, rooms.get(sample.roomSlug)));
  }
  results.push(await createOrReuseImageMessage(rooms.get(IMAGE_MESSAGE.roomSlug)));

  const attachedUpload = await prisma.chatMessage.findUnique({
    where: {
      roomId_clientMessageId: {
        roomId: rooms.get(IMAGE_MESSAGE.roomSlug),
        clientMessageId: IMAGE_MESSAGE.clientMessageId
      }
    },
    select: {
      imageUpload: {
        select: { id: true, storageKey: true, byteSize: true, mimeType: true }
      }
    }
  });
  if (!attachedUpload?.imageUpload) {
    throw new Error('Tin demo ảnh chưa liên kết được với upload trong database.');
  }
  const file = await fs.stat(imagePath(attachedUpload.imageUpload.id));

  console.log(JSON.stringify({
    messages: results,
    image: {
      storageKey: attachedUpload.imageUpload.storageKey,
      filePath: imagePath(attachedUpload.imageUpload.id),
      mimeType: attachedUpload.imageUpload.mimeType,
      databaseBytes: attachedUpload.imageUpload.byteSize,
      fileBytes: file.size,
      sizeMatches: attachedUpload.imageUpload.byteSize === file.size
    }
  }, null, 2));
}

if (require.main === module) {
  main()
    .catch((error) => {
      console.error('Không thể tạo dữ liệu chat demo:', error);
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}

module.exports = { main };
