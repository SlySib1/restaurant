const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { randomUUID } = require('node:crypto');
const { ChatInputError } = require('../chat/content');
const { createChatRouter } = require('../routes/chat');

function createMemoryPrisma() {
  const rooms = [
    { slug: 'bep-phuc-vu', name: 'Bếp & Phục vụ' },
    { slug: 'thu-ngan-quan-ly', name: 'Thu ngân & Quản lý' }
  ];
  const messages = [
    { id: 1, roomSlug: 'bep-phuc-vu', senderName: 'Bếp', bodySanitized: '<p>Một</p>' },
    { id: 2, roomSlug: 'bep-phuc-vu', senderName: 'Bếp', bodySanitized: '<p>Hai</p>' },
    { id: 3, roomSlug: 'bep-phuc-vu', senderName: 'Phục vụ', bodySanitized: '<p>Ba</p>' },
    { id: 4, roomSlug: 'thu-ngan-quan-ly', senderName: 'Thu ngân', bodySanitized: '<p>Bốn</p>' }
  ].map((message, index) => ({
    ...message,
    clientMsgId: randomUUID(),
    attachmentId: null,
    createdAt: new Date(Date.UTC(2026, 0, index + 1))
  }));

  const prisma = {
    chatRoom: {
      async upsert() {},
      async findMany() { return rooms; },
      async findUnique({ where }) {
        return rooms.find((room) => room.slug === where.slug) || null;
      }
    },
    chatMessage: {
      async findMany({ where, orderBy, take }) {
        let rows = messages.filter((message) => message.roomSlug === where.roomSlug);
        if (where.id?.gt !== undefined) rows = rows.filter((message) => message.id > where.id.gt);
        if (where.id?.lt !== undefined) rows = rows.filter((message) => message.id < where.id.lt);
        rows.sort((left, right) => left.id - right.id);
        if (orderBy.id === 'desc') rows.reverse();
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

test('history pages by auto-increment id and isolates rooms by slug', async (t) => {
  const { prisma } = createMemoryPrisma();
  const server = await createServer(prisma);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/chat`;

  const newest = await (await fetch(`${baseUrl}/rooms/bep-phuc-vu/messages?limit=2`)).json();
  assert.deepEqual(newest.data.items.map((message) => message.id), [2, 3]);
  assert.equal(newest.data.hasMore, true);
  assert.ok(newest.data.items.every((message) => message.room_slug === 'bep-phuc-vu'));

  const older = await (await fetch(`${baseUrl}/rooms/bep-phuc-vu/messages?before_id=2&limit=2`)).json();
  assert.deepEqual(older.data.items.map((message) => message.id), [1]);
  assert.equal(older.data.hasMore, false);

  const catchUp = await (await fetch(`${baseUrl}/rooms/bep-phuc-vu/messages?after_id=0&limit=2`)).json();
  assert.deepEqual(catchUp.data.items.map((message) => message.id), [1, 2]);
  assert.equal(catchUp.data.hasMore, true);

  const nextCatchUp = await (await fetch(`${baseUrl}/rooms/bep-phuc-vu/messages?after_id=2&limit=2`)).json();
  assert.deepEqual(nextCatchUp.data.items.map((message) => message.id), [3]);
  assert.equal(nextCatchUp.data.hasMore, false);

  const isolated = await (await fetch(`${baseUrl}/rooms/thu-ngan-quan-ly/messages?limit=50`)).json();
  assert.deepEqual(isolated.data.items.map((message) => message.id), [4]);
  assert.ok(isolated.data.items.every((message) => message.room_slug === 'thu-ngan-quan-ly'));
});

test('rejects invalid cursors, invalid slugs and unknown rooms', async (t) => {
  const { prisma } = createMemoryPrisma();
  const server = await createServer(prisma);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/chat`;

  const both = await fetch(`${baseUrl}/rooms/bep-phuc-vu/messages?before_id=3&after_id=1`);
  assert.equal(both.status, 400);
  assert.equal((await both.json()).error.code, 'INVALID_CURSOR');

  const badCursor = await fetch(`${baseUrl}/rooms/bep-phuc-vu/messages?after_id=abc`);
  assert.equal((await badCursor.json()).error.code, 'INVALID_CURSOR');

  const badSlug = await fetch(`${baseUrl}/rooms/${encodeURIComponent('../etc')}/messages`);
  assert.equal(badSlug.status, 400);
  assert.equal((await badSlug.json()).error.code, 'INVALID_ROOM');

  const missing = await fetch(`${baseUrl}/rooms/khong-ton-tai/messages`);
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
