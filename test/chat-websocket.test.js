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
        const key = where.roomId_clientMessageId;
        return rows.find((row) =>
          row.roomId === key.roomId && row.clientMessageId === key.clientMessageId
        ) || null;
      }
    },
    async $transaction(callback) {
      if (failWrites) throw new Error('Injected database write failure.');
      const roomCopies = rooms.map((room) => ({ ...room }));
      const stagedRows = rows.slice();
      const result = await callback({
        chatUpload: {
          async updateMany() { return { count: 0 }; }
        },
        chatRoom: {
          async update({ where, data }) {
            const room = roomCopies.find((item) => item.id === where.id);
            if (!room) throw new Error('Room not found');
            room.lastSequence += BigInt(data.lastSequence.increment);
            return { lastSequence: room.lastSequence };
          }
        },
        chatMessage: {
          async create({ data }) {
            const row = { ...data, id: randomUUID(), createdAt: new Date() };
            stagedRows.push(row);
            return row;
          }
        }
      });
      rooms.splice(0, rooms.length, ...roomCopies);
      rows.splice(0, rows.length, ...stagedRows);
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

async function start(t, options) {
  const memory = createMemoryPrisma(options);
  const server = http.createServer();
  const transport = attachChatWebSocket(server, {
    prisma: memory.prisma,
    cleanupUploads: false,
    logger: { error() {} }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `ws://127.0.0.1:${server.address().port}/ws/chat`;
  t.after(async () => {
    for (const client of transport.webSocketServer.clients) client.terminate();
    transport.close();
    await new Promise((resolve) => server.close(resolve));
  });
  return { ...memory, url };
}

test('rooms are isolated and messages are persisted before one-time broadcast', async (t) => {
  const { rooms, rows, wasCommitted, url } = await start(t);
  const [first, second, sameRoom] = await Promise.all([
    connect(url), connect(url), connect(url)
  ]);
  t.after(() => {
    first.terminate();
    second.terminate();
    sameRoom.terminate();
  });
  const firstEvents = observe(first);
  const secondEvents = observe(second);
  const sameRoomEvents = observe(sameRoom);

  const clientMessageId = randomUUID();
  first.send(JSON.stringify({
    type: 'message:send',
    roomId: rooms[0].id,
    clientMessageId,
    senderName: 'A',
    content: { ops: [{ insert: 'Chưa tham gia\n' }] }
  }));
  assert.equal((await firstEvents.waitFor((event) =>
    event.type === 'error' && event.code === 'ROOM_NOT_JOINED'
  )).code, 'ROOM_NOT_JOINED');

  first.send(JSON.stringify({ type: 'room:join', roomId: 'invalid' }));
  assert.equal((await firstEvents.waitFor((event) =>
    event.type === 'error' && event.code === 'INVALID_ROOM'
  )).code, 'INVALID_ROOM');

  first.send(JSON.stringify({ type: 'room:join', roomId: randomUUID() }));
  assert.equal((await firstEvents.waitFor((event) =>
    event.type === 'error' && event.code === 'ROOM_NOT_FOUND'
  )).code, 'ROOM_NOT_FOUND');

  first.send(JSON.stringify({ type: 'room:join', roomId: rooms[0].id }));
  second.send(JSON.stringify({ type: 'room:join', roomId: rooms[1].id }));
  sameRoom.send(JSON.stringify({ type: 'room:join', roomId: rooms[0].id }));
  const joined = await Promise.all([
    firstEvents.waitFor((event) => event.type === 'room:joined'),
    secondEvents.waitFor((event) => event.type === 'room:joined'),
    sameRoomEvents.waitFor((event) => event.type === 'room:joined')
  ]);
  assert.deepEqual(joined.map((event) => event.room.id), [
    rooms[0].id, rooms[1].id, rooms[0].id
  ]);

  first.send(JSON.stringify({
    type: 'message:send',
    roomId: rooms[0].id,
    clientMessageId,
    senderName: 'A',
    content: {
      ops: [{ insert: 'Chỉ phòng chung\n', attributes: { bold: true } }]
    }
  }));
  const ack = await firstEvents.waitFor((event) =>
    event.type === 'message:ack' && event.clientMessageId === clientMessageId
  );
  const newMessage = await sameRoomEvents.waitFor((event) =>
    event.type === 'message:new' && event.message.clientMessageId === clientMessageId
  );
  assert.equal(wasCommitted(), true);
  assert.equal(newMessage.message.sequence, '1');
  assert.deepEqual(ack.message.content, {
    ops: [
      { insert: 'Chỉ phòng chung', attributes: { bold: true } },
      { insert: '\n' }
    ]
  });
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
    content: {
      ops: [{ insert: 'Chỉ phòng chung\n', attributes: { bold: true } }]
    }
  }));
  const retryAck = await sameRoomEvents.waitFor((event) =>
    event.type === 'message:ack' && event.clientMessageId === clientMessageId
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(retryAck.message.id, ack.message.id);
  assert.equal(rows.length, 1);
  assert.equal(sameRoomEvents.events.filter((event) =>
    event.type === 'message:new' && event.message.clientMessageId === clientMessageId
  ).length, 1);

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

  first.send(JSON.stringify({ type: 'room:leave' }));
  await firstEvents.waitFor((event) => event.type === 'room:left');
  first.send(JSON.stringify({
    type: 'message:send',
    roomId: rooms[0].id,
    clientMessageId: randomUUID(),
    senderName: 'A',
    content: { ops: [{ insert: 'Sau khi rời phòng\n' }] }
  }));
  assert.equal((await firstEvents.waitFor((event) =>
    event.type === 'error' && event.code === 'ROOM_NOT_JOINED'
  )).code, 'ROOM_NOT_JOINED');
});

test('a failed database write is reported and never broadcast to the room', async (t) => {
  const { rooms, rows, url } = await start(t, { failWrites: true });
  const sender = await connect(url);
  const peer = await connect(url);
  t.after(() => {
    sender.terminate();
    peer.terminate();
  });
  const senderEvents = observe(sender);
  const peerEvents = observe(peer);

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
    content: { ops: [{ insert: 'Không phát khi DB lỗi\n' }] }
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
