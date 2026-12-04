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
  const messages = [
    { roomId: rooms[0].id, sequence: 1n, senderName: 'Bếp', content: { ops: [{ insert: 'Một\n' }] } },
    { roomId: rooms[0].id, sequence: 2n, senderName: 'Bếp', content: { ops: [{ insert: 'Hai\n' }] } },
    { roomId: rooms[0].id, sequence: 3n, senderName: 'Phục vụ', content: { ops: [{ insert: 'Ba\n' }] } },
    { roomId: rooms[1].id, sequence: 1n, senderName: 'Thu ngân', content: { ops: [{ insert: 'Bốn\n' }] } }
  ].map((message, index) => ({
    ...message,
    id: randomUUID(),
    clientMessageId: randomUUID(),
    imageUploadId: null,
    createdAt: new Date(Date.UTC(2026, 0, index + 1))
  }));
  const prisma = {
    chatRoom: {
      async upsert() {},
      async findMany() { return rooms; },
      async findUnique({ where }) {
        return rooms.find((room) => room.id === where.id) || null;
      }
    },
    chatMessage: {
      async findMany({ where, orderBy, take }) {
        let rows = messages.filter((message) => message.roomId === where.roomId);
        if (where.sequence?.gt !== undefined) {
          rows = rows.filter((message) => message.sequence > where.sequence.gt);
        }
        if (where.sequence?.lte !== undefined) {
          rows = rows.filter((message) => message.sequence <= where.sequence.lte);
        }
        if (where.sequence?.lt !== undefined) {
          rows = rows.filter((message) => message.sequence < where.sequence.lt);
        }
        rows.sort((left, right) => left.sequence < right.sequence ? -1 : 1);
        if (orderBy.sequence === 'desc') rows.reverse();
        return rows.slice(0, take);
      }
    }
  };
  return { prisma, rooms, messages };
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

test('history pages by room-specific sequence and isolates rooms', async (t) => {
  const { prisma, rooms } = createMemoryPrisma();
  const server = await createServer(prisma);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/chat`;
  const general = rooms[0].id;

  const newest = await (await fetch(`${baseUrl}/rooms/${general}/messages?limit=2`)).json();
  assert.deepEqual(newest.data.items.map((message) => message.sequence), ['2', '3']);
  assert.equal(newest.data.hasMore, true);
  assert.ok(newest.data.items.every((message) => message.roomId === general));

  const older = await (await fetch(`${baseUrl}/rooms/${general}/messages?before=2&limit=2`)).json();
  assert.deepEqual(older.data.items.map((message) => message.sequence), ['1']);
  assert.equal(older.data.hasMore, false);

  const catchUp = await (await fetch(`${baseUrl}/rooms/${general}/messages?after=0&through=3&limit=2`)).json();
  assert.deepEqual(catchUp.data.items.map((message) => message.sequence), ['1', '2']);
  assert.equal(catchUp.data.hasMore, true);

  const nextCatchUp = await (await fetch(`${baseUrl}/rooms/${general}/messages?after=2&through=3&limit=2`)).json();
  assert.deepEqual(nextCatchUp.data.items.map((message) => message.sequence), ['3']);
  assert.equal(nextCatchUp.data.hasMore, false);

  const isolated = await (await fetch(`${baseUrl}/rooms/${rooms[1].id}/messages?limit=50`)).json();
  assert.deepEqual(isolated.data.items.map((message) => message.content.ops[0].insert), ['Bốn\n']);
  assert.ok(isolated.data.items.every((message) => message.roomId === rooms[1].id));
});

test('rejects invalid cursors, invalid room IDs and unknown rooms', async (t) => {
  const { prisma } = createMemoryPrisma();
  const server = await createServer(prisma);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/chat`;
  const roomId = randomUUID();

  const both = await fetch(`${baseUrl}/rooms/${roomId}/messages?before=3&after=1`);
  assert.equal(both.status, 400);
  assert.equal((await both.json()).error.code, 'INVALID_CURSOR');

  const badCursor = await fetch(`${baseUrl}/rooms/${roomId}/messages?after=abc`);
  assert.equal((await badCursor.json()).error.code, 'INVALID_CURSOR');

  const badRoomId = await fetch(`${baseUrl}/rooms/not-a-uuid/messages`);
  assert.equal(badRoomId.status, 400);
  assert.equal((await badRoomId.json()).error.code, 'INVALID_ROOM');

  const missing = await fetch(`${baseUrl}/rooms/${roomId}/messages`);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error.code, 'ROOM_NOT_FOUND');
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
