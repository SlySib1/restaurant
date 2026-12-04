const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createChatMessage } = require('../chat/messages');

function createMemoryPrisma() {
  const rooms = new Map([
    [randomUUID(), { lastSequence: 0n }],
    [randomUUID(), { lastSequence: 0n }]
  ]);
  const rows = [];
  const uploads = new Map();
  const roomIds = [...rooms.keys()];
  let committed = false;

  const prisma = {
    chatMessage: {
      async findUnique({ where }) {
        const key = where.roomId_clientMessageId;
        const row = rows.find((item) =>
          item.roomId === key.roomId && item.clientMessageId === key.clientMessageId
        );
        return row || null;
      }
    },
    async $transaction(callback) {
      const transactionRooms = new Map([...rooms].map(([id, room]) => [id, { ...room }]));
      const transactionUploads = new Map([...uploads].map(([id, upload]) => [id, { ...upload }]));
      const transactionRows = rows.slice();
      const result = await callback({
        chatUpload: {
          async updateMany({ where, data }) {
            const upload = transactionUploads.get(where.id);
            if (!upload ||
                upload.attachedAt !== where.attachedAt ||
                upload.cleanupStartedAt !== where.cleanupStartedAt ||
                upload.expiresAt <= where.expiresAt.gt) {
              return { count: 0 };
            }
            upload.attachedAt = data.attachedAt;
            return { count: 1 };
          }
        },
        chatRoom: {
          async update({ where, data }) {
            const room = transactionRooms.get(where.id);
            if (!room) throw new Error('Room not found');
            room.lastSequence += BigInt(data.lastSequence.increment);
            return { lastSequence: room.lastSequence };
          }
        },
        chatMessage: {
          async create({ data }) {
            const row = {
              ...data,
              id: randomUUID(),
              createdAt: new Date()
            };
            transactionRows.push(row);
            return row;
          }
        }
      });

      rooms.clear();
      for (const [id, room] of transactionRooms) rooms.set(id, room);
      uploads.clear();
      for (const [id, upload] of transactionUploads) uploads.set(id, upload);
      rows.splice(0, rows.length, ...transactionRows);
      committed = true;
      return result;
    }
  };

  return { prisma, rooms, rows, uploads, roomIds, wasCommitted: () => committed };
}

function addPendingUpload(uploads, { expired = false } = {}) {
  const id = randomUUID();
  uploads.set(id, {
    id,
    attachedAt: null,
    cleanupStartedAt: null,
    expiresAt: new Date(Date.now() + (expired ? -60_000 : 20 * 60 * 1000))
  });
  return id;
}

function messageInput(roomId, overrides = {}) {
  return {
    roomId,
    clientMessageId: randomUUID(),
    senderName: 'Bếp',
    content: { ops: [{ insert: 'Xin chào\n', attributes: { bold: true } }] },
    ...overrides
  };
}

test('stores sanitized Delta content with a room-specific sequence', async () => {
  const { prisma, rows, roomIds } = createMemoryPrisma();
  const result = await createChatMessage(prisma, messageInput(roomIds[0], {
    senderName: '  Bếp trưởng ',
    content: {
      ops: [
        { insert: 'Cháy', attributes: { bold: true, color: 'red' } },
        { insert: '\n' }
      ]
    }
  }));
  const next = await createChatMessage(prisma, messageInput(roomIds[1]));

  assert.equal(result.created, true);
  assert.equal(result.message.sequence, '1');
  assert.equal(result.message.roomId, roomIds[0]);
  assert.equal(result.message.senderName, 'Bếp trưởng');
  assert.deepEqual(result.message.content, {
    ops: [{ insert: 'Cháy', attributes: { bold: true } }, { insert: '\n' }]
  });
  assert.equal(result.message.imageUrl, null);
  assert.equal(next.message.sequence, '1');
  assert.equal(rows.length, 2);
});

test('retries with the same idempotency key reuse the persisted message', async () => {
  const { prisma, rows, roomIds } = createMemoryPrisma();
  const input = messageInput(roomIds[0]);
  const first = await createChatMessage(prisma, input);
  const retry = await createChatMessage(prisma, input);

  assert.equal(first.created, true);
  assert.equal(retry.created, false);
  assert.equal(first.message.id, retry.message.id);
  assert.equal(rows.length, 1);
});

test('rejects idempotency-key reuse with different content but scopes keys per room', async () => {
  const { prisma, roomIds } = createMemoryPrisma();
  const input = messageInput(roomIds[0]);
  await createChatMessage(prisma, input);

  await assert.rejects(
    createChatMessage(prisma, messageInput(roomIds[0], {
      clientMessageId: input.clientMessageId,
      content: { ops: [{ insert: 'Different content\n' }] }
    })),
    { code: 'IDEMPOTENCY_CONFLICT', status: 409 }
  );
  const otherRoom = await createChatMessage(prisma, messageInput(roomIds[1], {
    clientMessageId: input.clientMessageId
  }));
  assert.equal(otherRoom.created, true);
});

test('an image can be attached once and only before expiry', async () => {
  const { prisma, rows, uploads, roomIds } = createMemoryPrisma();
  const imageUploadId = addPendingUpload(uploads);

  const sent = await createChatMessage(prisma, messageInput(roomIds[0], {
    content: { ops: [{ insert: '\n' }] },
    imageUploadId
  }));
  assert.equal(sent.message.imageUrl, `/media/chat/${imageUploadId}.webp`);
  assert.ok(uploads.get(imageUploadId).attachedAt);
  assert.equal(rows.length, 1);

  await assert.rejects(
    createChatMessage(prisma, messageInput(roomIds[0], {
      content: { ops: [{ insert: '\n' }] },
      imageUploadId
    })),
    { code: 'IMAGE_UPLOAD_UNAVAILABLE', status: 409 }
  );
  await assert.rejects(
    createChatMessage(prisma, messageInput(roomIds[0], {
      content: { ops: [{ insert: 'Expired\n' }] },
      imageUploadId: addPendingUpload(uploads, { expired: true })
    })),
    { code: 'IMAGE_UPLOAD_UNAVAILABLE', status: 409 }
  );
});

test('a concurrent retry of an attached image returns the committed message', async () => {
  const { prisma, rows, uploads, roomIds } = createMemoryPrisma();
  const input = messageInput(roomIds[0], {
    content: { ops: [{ insert: 'Image\n' }] },
    imageUploadId: addPendingUpload(uploads)
  });
  const committed = await createChatMessage(prisma, input);
  let lookups = 0;
  const racingPrisma = {
    chatMessage: {
      async findUnique() {
        lookups += 1;
        return lookups === 1 ? null : rows[0];
      }
    },
    async $transaction() {
      throw Object.assign(new Error('The competing request attached this upload first.'), {
        code: 'IMAGE_UPLOAD_UNAVAILABLE'
      });
    }
  };

  const retry = await createChatMessage(racingPrisma, input);
  assert.equal(retry.created, false);
  assert.equal(retry.message.id, committed.message.id);
  assert.equal(rows.length, 1);
});

test('rejects empty messages and invalid idempotency keys', async () => {
  const { prisma, roomIds } = createMemoryPrisma();
  await assert.rejects(
    createChatMessage(prisma, messageInput(roomIds[0], {
      content: { ops: [{ insert: '\n' }] }
    })),
    { code: 'EMPTY_MESSAGE' }
  );
  await assert.rejects(
    createChatMessage(prisma, messageInput(roomIds[0], { clientMessageId: 'not-a-uuid' })),
    { code: 'INVALID_MESSAGE_ID' }
  );
});
