const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { WebSocket } = require('ws');
const { attachChatWebSocket } = require('../chat/websocket');

function createMemoryPrisma({ failWrites = false } = {}) {
  const rooms = [
    { id: randomUUID(), slug: 'general', name: 'Phòng chung', lastSequence: 0n },
    { id: randomUUID(), slug: 'kitchen', name: 'Phòng bếp', lastSequence: 0n }
  ];
  const rows = [];
  let committed = false;
  const prisma = {
    chatRoom: {
      async findUnique({ where }) {
        return rooms.find((room) => room.id === where.id) || null;
      }
    },
    chatMessage: {
      async findUnique({ where }) {
        return rows.find((row) =>
          row.roomId === where.roomId_clientMessageId.roomId &&
          row.clientMessageId === where.roomId_clientMessageId.clientMessageId
        ) || null;
      }
    },
    async $transaction(callback) {
      if (failWrites) throw new Error('Injected database write failure.');
      const result = await callback({
        chatRoom: {
          async update({ where }) {
            const room = rooms.find((item) => item.id === where.id);
            room.lastSequence += 1n;
            return { lastSequence: room.lastSequence };
          }
        },
        chatMessage: {
          async create({ data }) {
            const row = { ...data, id: randomUUID(), createdAt: new Date() };
            rows.push(row);
            return row;
          }
        },
        chatUpload: {
          async updateMany() {
            return { count: 0 };
          }
        }
      });
      committed = true;
      return result;
    }
  };
  return { prisma, rooms, rows, wasCommitted: () => committed };
}

function observe(socket) {
  const events = [];
  const waiters = [];
  socket.on('message', (buffer) => {
    const event = JSON.parse(buffer.toString());
    events.push(event);
    for (const waiter of [...waiters]) {
      if (!waiter.predicate(event)) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      clearTimeout(waiter.timer);
      waiter.resolve(event);
    }
  });
  return {
    events,
    waitFor(predicate) {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          resolve,
          timer: setTimeout(() => {
            waiters.splice(waiters.indexOf(waiter), 1);
            reject(new Error('Timed out waiting for WebSocket event.'));
          }, 3000)
        };
        waiters.push(waiter);
      });
    }
  };
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });
}

test('WebSocket requires room membership, isolates rooms, and persists before broadcast', async (t) => {
  const { prisma, rooms, rows, wasCommitted } = createMemoryPrisma();
  const server = http.createServer();
  const transport = attachChatWebSocket(server, {
    prisma,
    cleanupUploads: false,
    logger: { error() {} }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `ws://127.0.0.1:${server.address().port}/ws/chat`;
  const first = await connect(url);
  const second = await connect(url);
  const sameRoom = await connect(url);
  const firstEvents = observe(first);
  const secondEvents = observe(second);
  const sameRoomEvents = observe(sameRoom);

  t.after(async () => {
    first.terminate();
    second.terminate();
    sameRoom.terminate();
    transport.close();
    await new Promise((resolve) => server.close(resolve));
  });

  first.send(JSON.stringify({
    type: 'message:send',
    roomId: rooms[0].id,
    clientMessageId: randomUUID(),
    senderName: 'A',
    content: { ops: [{ insert: 'Chưa tham gia\n' }] }
  }));
  assert.equal((await firstEvents.waitFor((event) => event.type === 'error')).code, 'ROOM_NOT_JOINED');

  first.send(JSON.stringify({ type: 'room:join', roomId: rooms[0].id }));
  second.send(JSON.stringify({ type: 'room:join', roomId: rooms[1].id }));
  sameRoom.send(JSON.stringify({ type: 'room:join', roomId: rooms[0].id }));
  await Promise.all([
    firstEvents.waitFor((event) => event.type === 'room:joined'),
    secondEvents.waitFor((event) => event.type === 'room:joined'),
    sameRoomEvents.waitFor((event) => event.type === 'room:joined')
  ]);

  const clientMessageId = randomUUID();
  first.send(JSON.stringify({
    type: 'message:send',
    roomId: rooms[0].id,
    clientMessageId,
    senderName: 'A',
    content: { ops: [{ insert: 'Chỉ phòng chung\n' }] }
  }));
  await Promise.all([
    firstEvents.waitFor((event) => {
      if (event.type !== 'message:ack' || event.clientMessageId !== clientMessageId) return false;
      assert.equal(wasCommitted(), true);
      return true;
    }),
    firstEvents.waitFor((event) => {
      if (event.type !== 'message:new' || event.message.clientMessageId !== clientMessageId) return false;
      assert.equal(wasCommitted(), true);
      return true;
    })
  ]);
  await sameRoomEvents.waitFor((event) =>
    event.type === 'message:new' && event.message.clientMessageId === clientMessageId
  );
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(rows.length, 1);
  assert.equal(rows[0].roomId, rooms[0].id);
  assert.equal(secondEvents.events.some((event) =>
    event.type === 'message:new' && event.message.clientMessageId === clientMessageId
  ), false);

  sameRoom.send(JSON.stringify({
    type: 'message:send',
    roomId: rooms[0].id,
    clientMessageId,
    senderName: 'A',
    content: { ops: [{ insert: 'Chỉ phòng chung\n' }] }
  }));
  const retryAck = await sameRoomEvents.waitFor((event) =>
    event.type === 'message:ack' && event.clientMessageId === clientMessageId
  );
  assert.equal(retryAck.message.id, rows[0].id);
  assert.equal(rows.length, 1);

  first.send(JSON.stringify({
    type: 'message:send',
    roomId: rooms[1].id,
    clientMessageId: randomUUID(),
    senderName: 'A',
    content: { ops: [{ insert: 'Không được phép\n' }] }
  }));
  assert.equal((await firstEvents.waitFor((event) =>
    event.type === 'error' && event.code === 'ROOM_NOT_JOINED'
  )).code, 'ROOM_NOT_JOINED');
});

test('a failed database write is reported and never broadcast to the room', async (t) => {
  const { prisma, rooms, rows } = createMemoryPrisma({ failWrites: true });
  const server = http.createServer();
  const transport = attachChatWebSocket(server, {
    prisma,
    cleanupUploads: false,
    logger: { error() {} }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `ws://127.0.0.1:${server.address().port}/ws/chat`;
  const sender = await connect(url);
  const peer = await connect(url);
  const senderEvents = observe(sender);
  const peerEvents = observe(peer);

  t.after(async () => {
    sender.terminate();
    peer.terminate();
    transport.close();
    await new Promise((resolve) => server.close(resolve));
  });

  sender.send(JSON.stringify({ type: 'room:join', roomId: rooms[0].id }));
  peer.send(JSON.stringify({ type: 'room:join', roomId: rooms[0].id }));
  await Promise.all([
    senderEvents.waitFor((event) => event.type === 'room:joined'),
    peerEvents.waitFor((event) => event.type === 'room:joined')
  ]);

  const clientMessageId = randomUUID();
  sender.send(JSON.stringify({
    type: 'message:send',
    roomId: rooms[0].id,
    clientMessageId,
    senderName: 'A',
    content: { ops: [{ insert: 'Không được phát khi DB lỗi\n' }] }
  }));

  assert.equal((await senderEvents.waitFor((event) =>
    event.type === 'error' && event.code === 'INTERNAL_SERVER_ERROR'
  )).code, 'INTERNAL_SERVER_ERROR');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(rows.length, 0);
  assert.equal(peerEvents.events.some((event) =>
    event.type === 'message:new' && event.message.clientMessageId === clientMessageId
  ), false);
});
