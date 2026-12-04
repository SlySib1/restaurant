const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { randomUUID } = require('node:crypto');
const { ChatInputError } = require('../chat/content');
const { createChatRouter } = require('../routes/chat');

function createMemoryPrisma() {
  const rooms = [
    { id: randomUUID(), slug: 'general', name: 'Phòng chung', lastSequence: 3n },
    { id: randomUUID(), slug: 'kitchen', name: 'Phòng bếp', lastSequence: 1n }
  ];
  const messages = rooms.flatMap((room, roomIndex) =>
    Array.from({ length: Number(room.lastSequence) }, (_, index) => ({
      id: randomUUID(),
      roomId: room.id,
      sequence: BigInt(index + 1),
      clientMessageId: randomUUID(),
      senderName: `Người ${roomIndex + 1}`,
      content: { ops: [{ insert: `Tin ${index + 1}\n` }] },
      imageUploadId: null,
      createdAt: new Date(Date.UTC(2026, 0, index + 1))
    }))
  );
  const prisma = {
    chatRoom: {
      async upsert() {},
      async findMany() { return rooms; },
      async findUnique({ where }) { return rooms.find((room) => room.id === where.id) || null; }
    },
    chatMessage: {
      async findMany({ where, orderBy, take }) {
        let rows = messages.filter((message) => message.roomId === where.roomId);
        if (where.sequence?.gt !== undefined) rows = rows.filter((message) => message.sequence > where.sequence.gt);
        if (where.sequence?.lt !== undefined) rows = rows.filter((message) => message.sequence < where.sequence.lt);
        if (where.sequence?.lte !== undefined) rows = rows.filter((message) => message.sequence <= where.sequence.lte);
        rows.sort((left, right) => left.sequence < right.sequence ? -1 : 1);
        if (orderBy.sequence === 'desc') rows.reverse();
        return rows.slice(0, take);
      }
    }
  };
  return { prisma, rooms };
}

async function createServer(prisma) {
  const app = express();
  app.use('/api/chat', createChatRouter(prisma));
  app.use('/api/chat', (error, req, res, next) => {
    if (!(error instanceof ChatInputError)) return next(error);
    return res.status(error.status).json({ ok: false, error: { code: error.code, message: error.message } });
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

test('history cursor pages replay persisted messages in order and isolate rooms', async (t) => {
  const { prisma, rooms } = createMemoryPrisma();
  const server = await createServer(prisma);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/chat`;

  const firstPageResponse = await fetch(
    `${baseUrl}/rooms/${rooms[0].id}/messages?after=1&through=3&limit=1`
  );
  const firstPage = await firstPageResponse.json();
  assert.equal(firstPage.data.items[0].sequence, '2');
  assert.equal(firstPage.data.hasMore, true);

  const nextResponse = await fetch(
    `${baseUrl}/rooms/${rooms[0].id}/messages?after=${firstPage.data.nextCursor}&through=3&limit=1`
  );
  const nextPage = await nextResponse.json();
  assert.equal(nextPage.data.items[0].sequence, '3');
  assert.equal(nextPage.data.hasMore, false);

  const isolatedResponse = await fetch(`${baseUrl}/rooms/${rooms[1].id}/messages?limit=50`);
  const isolated = await isolatedResponse.json();
  assert.deepEqual(isolated.data.items.map((message) => message.sequence), ['1']);
  assert.ok(isolated.data.items.every((message) => message.roomId === rooms[1].id));
});

test('rejects fake image bytes even when the upload claims to be PNG', async (t) => {
  const { prisma } = createMemoryPrisma();
  const server = await createServer(prisma);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const form = new FormData();
  form.append(
    'image',
    new Blob([Buffer.from('not a PNG')], { type: 'image/png' }),
    'fake.png'
  );

  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/api/chat/uploads`,
    { method: 'POST', body: form }
  );
  const payload = await response.json();

  assert.equal(response.status, 400);
  assert.equal(payload.error.code, 'INVALID_IMAGE');
});
