const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createChatMessage } = require('../chat/messages');

function createMemoryPrisma() {
  let nextId = 1;
  const rows = [];
  const uploads = new Map();

  const prisma = {
    chatMessage: {
      async findUnique({ where }) {
        return rows.find((row) => row.clientMsgId === where.clientMsgId) || null;
      }
    },
    async $transaction(callback) {
      return callback({
        chatUpload: {
          async updateMany({ where }) {
            const upload = uploads.get(where.id);
            if (!upload || upload.status !== where.status || upload.expiresAt <= where.expiresAt.gt) {
              return { count: 0 };
            }
            upload.status = 'ATTACHED';
            upload.attachedAt = new Date();
            return { count: 1 };
          }
        },
        chatMessage: {
          async create({ data }) {
            const row = { ...data, id: nextId, createdAt: new Date() };
            nextId += 1;
            rows.push(row);
            return row;
          }
        }
      });
    }
  };

  return { prisma, rows, uploads };
}

function addPendingUpload(uploads, { expired = false } = {}) {
  const id = randomUUID();
  uploads.set(id, {
    id,
    status: 'PENDING',
    attachedAt: null,
    expiresAt: new Date(Date.now() + (expired ? -60_000 : 20 * 60 * 1000))
  });
  return id;
}

test('stores an auto-increment id, sanitized HTML and room_slug', async () => {
  const { prisma, rows } = createMemoryPrisma();
  const result = await createChatMessage(prisma, {
    room_slug: 'bep-phuc-vu',
    client_msg_id: randomUUID(),
    sender_name: '  Bếp trưởng ',
    body: '<p><strong>Cháy</strong><script>alert(1)</script></p>'
  });

  assert.equal(result.created, true);
  assert.equal(result.message.id, 1);
  assert.equal(result.message.room_slug, 'bep-phuc-vu');
  assert.equal(result.message.sender_name, 'Bếp trưởng');
  assert.equal(result.message.body_sanitized, '<p><strong>Cháy</strong></p>');
  assert.equal(result.message.attachment_id, null);
  assert.equal(result.message.attachment_url, null);
  assert.equal(rows.length, 1);
});

test('retries with the same client_msg_id reuse the persisted message', async () => {
  const { prisma, rows } = createMemoryPrisma();
  const input = {
    room_slug: 'thu-ngan-quan-ly',
    client_msg_id: randomUUID(),
    sender_name: 'Thu ngân',
    body: '<p>Xin chào</p>'
  };

  const first = await createChatMessage(prisma, input);
  const retry = await createChatMessage(prisma, input);

  assert.equal(first.created, true);
  assert.equal(retry.created, false);
  assert.equal(first.message.id, retry.message.id);
  assert.equal(rows.length, 1);
});

test('does not reuse a client_msg_id for different content or a different room', async () => {
  const { prisma } = createMemoryPrisma();
  const client_msg_id = randomUUID();
  await createChatMessage(prisma, {
    room_slug: 'bep-phuc-vu',
    client_msg_id,
    sender_name: 'Bếp',
    body: '<p>Tin đầu</p>'
  });

  await assert.rejects(
    createChatMessage(prisma, {
      room_slug: 'bep-phuc-vu',
      client_msg_id,
      sender_name: 'Bếp',
      body: '<p>Tin khác</p>'
    }),
    { code: 'IDEMPOTENCY_CONFLICT', status: 409 }
  );
  await assert.rejects(
    createChatMessage(prisma, {
      room_slug: 'thu-ngan-quan-ly',
      client_msg_id,
      sender_name: 'Bếp',
      body: '<p>Tin đầu</p>'
    }),
    { code: 'IDEMPOTENCY_CONFLICT', status: 409 }
  );
});

test('an attachment can be attached once and only while pending', async () => {
  const { prisma, rows, uploads } = createMemoryPrisma();
  const attachment_id = addPendingUpload(uploads);

  const sent = await createChatMessage(prisma, {
    room_slug: 'bep-phuc-vu',
    client_msg_id: randomUUID(),
    sender_name: 'Bếp',
    body: '',
    attachment_id
  });
  assert.equal(sent.message.attachment_id, attachment_id);
  assert.equal(sent.message.attachment_url, `/media/chat/${attachment_id}.webp`);
  assert.equal(uploads.get(attachment_id).status, 'ATTACHED');
  assert.equal(rows.length, 1);

  await assert.rejects(
    createChatMessage(prisma, {
      room_slug: 'bep-phuc-vu',
      client_msg_id: randomUUID(),
      sender_name: 'Bếp',
      body: '',
      attachment_id
    }),
    { code: 'ATTACHMENT_UNAVAILABLE', status: 409 }
  );
});

test('expired pending attachments are rejected', async () => {
  const { prisma, uploads } = createMemoryPrisma();
  const attachment_id = addPendingUpload(uploads, { expired: true });

  await assert.rejects(
    createChatMessage(prisma, {
      room_slug: 'bep-phuc-vu',
      client_msg_id: randomUUID(),
      sender_name: 'Bếp',
      body: 'Còn hạn?',
      attachment_id
    }),
    { code: 'ATTACHMENT_UNAVAILABLE', status: 409 }
  );
});

test('rejects empty messages, invalid keys and unknown rooms', async () => {
  const { prisma } = createMemoryPrisma();
  const base = { room_slug: 'bep-phuc-vu', sender_name: 'Bếp', body: '' };

  await assert.rejects(
    createChatMessage(prisma, { ...base, client_msg_id: randomUUID() }),
    { code: 'EMPTY_MESSAGE' }
  );
  await assert.rejects(
    createChatMessage(prisma, { ...base, client_msg_id: 'not-a-uuid', body: '<p>x</p>' }),
    { code: 'INVALID_MESSAGE_ID' }
  );
  await assert.rejects(
    createChatMessage(prisma, { ...base, room_slug: 'Bad Slug', client_msg_id: randomUUID(), body: '<p>x</p>' }),
    { code: 'INVALID_ROOM' }
  );
});
