const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createChatMessage } = require('../chat/messages');

function createMemoryPrisma() {
  const roomId = randomUUID();
  const rows = [];
  let lastSequence = 0n;

  const chatMessage = {
    async findUnique({ where }) {
      return rows.find((row) =>
        row.roomId === where.roomId_clientMessageId.roomId &&
        row.clientMessageId === where.roomId_clientMessageId.clientMessageId
      ) || null;
    }
  };
  const prisma = {
    chatMessage,
    async $transaction(callback) {
      return callback({
        chatUpload: {
          async updateMany() {
            return { count: 0 };
          }
        },
        chatRoom: {
          async update() {
            lastSequence += 1n;
            return { lastSequence };
          }
        },
        chatMessage: {
          async create({ data }) {
            if (rows.some((row) =>
              row.roomId === data.roomId && row.clientMessageId === data.clientMessageId
            )) {
              const error = new Error('Duplicate idempotency key');
              error.code = 'P2002';
              throw error;
            }
            const row = {
              ...data,
              id: randomUUID(),
              createdAt: new Date()
            };
            rows.push(row);
            return row;
          }
        }
      });
    }
  };

  return { prisma, roomId, rows };
}

test('retries with the same idempotency key reuse the persisted message', async () => {
  const { prisma, roomId, rows } = createMemoryPrisma();
  const input = {
    roomId,
    clientMessageId: randomUUID(),
    senderName: 'Người gửi',
    content: { ops: [{ insert: 'Xin chào\n' }] }
  };

  const first = await createChatMessage(prisma, input);
  const retry = await createChatMessage(prisma, input);

  assert.equal(first.created, true);
  assert.equal(retry.created, false);
  assert.equal(first.message.id, retry.message.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sequence, 1n);
});

test('does not reuse an idempotency key for different content', async () => {
  const { prisma, roomId } = createMemoryPrisma();
  const clientMessageId = randomUUID();
  await createChatMessage(prisma, {
    roomId,
    clientMessageId,
    senderName: 'Người gửi',
    content: { ops: [{ insert: 'Tin đầu\n' }] }
  });

  await assert.rejects(
    createChatMessage(prisma, {
      roomId,
      clientMessageId,
      senderName: 'Người gửi',
      content: { ops: [{ insert: 'Tin khác\n' }] }
    }),
    { code: 'IDEMPOTENCY_CONFLICT', status: 409 }
  );
});
