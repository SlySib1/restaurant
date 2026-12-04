const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { WebSocket } = require('ws');
const { attachChatWebSocket } = require('../chat/websocket');

function createMemoryPrisma({ failWrites = false } = {}) {
  const rooms = [
    { slug: 'bep-phuc-vu', name: 'Bếp & Phục vụ' },
    { slug: 'thu-ngan-quan-ly', name: 'Thu ngân & Quản lý' }
  ];
  const rows = [];
  let nextId = 1;
  let committed = false;

  const prisma = {
    chatRoom: {
      async findUnique({ where }) {
        return rooms.find((room) => room.slug === where.slug) || null;
      }
    },
    chatMessage: {
      async findUnique({ where }) {
        return rows.find((row) => row.clientMsgId === where.clientMsgId) || null;
      }
    },
    async $transaction(callback) {
      if (failWrites) throw new Error('Injected database write failure.');
      const result = await callback({
        chatUpload: {
          async updateMany() { return { count: 0 }; }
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

test('rooms are joined by slug, isolated and persisted before broadcast', async (t) => {
  const { rooms, rows, wasCommitted, url } = await start(t);
  const first = await connect(url);
  const second = await connect(url);
  const sameRoom = await connect(url);
  t.after(() => {
    first.terminate();
    second.terminate();
    sameRoom.terminate();
  });
  const firstEvents = observe(first);
  const secondEvents = observe(second);
  const sameRoomEvents = observe(sameRoom);

  first.send(JSON.stringify({
    type: 'message:send',
    room_slug: rooms[0].slug,
    client_msg_id: randomUUID(),
    sender_name: 'A',
    body: '<p>Chưa tham gia</p>'
  }));
  assert.equal((await firstEvents.waitFor((event) =>
    event.type === 'error' && event.code === 'ROOM_NOT_JOINED'
  )).code, 'ROOM_NOT_JOINED');

  first.send(JSON.stringify({ type: 'room:join', room_slug: 'Bad Slug' }));
  assert.equal((await firstEvents.waitFor((event) =>
    event.type === 'error' && event.code === 'INVALID_ROOM'
  )).code, 'INVALID_ROOM');

  first.send(JSON.stringify({ type: 'room:join', room_slug: 'khong-ton-tai' }));
  assert.equal((await firstEvents.waitFor((event) =>
    event.type === 'error' && event.code === 'ROOM_NOT_FOUND'
  )).code, 'ROOM_NOT_FOUND');

  first.send(JSON.stringify({ type: 'room:join', room_slug: rooms[0].slug }));
  second.send(JSON.stringify({ type: 'room:join', room_slug: rooms[1].slug }));
  sameRoom.send(JSON.stringify({ type: 'room:join', room_slug: rooms[0].slug }));
  const joined = await Promise.all([
    firstEvents.waitFor((event) => event.type === 'room:joined'),
    secondEvents.waitFor((event) => event.type === 'room:joined'),
    sameRoomEvents.waitFor((event) => event.type === 'room:joined')
  ]);
  assert.deepEqual(joined.map((event) => event.room.slug), [
    'bep-phuc-vu', 'thu-ngan-quan-ly', 'bep-phuc-vu'
  ]);

  const client_msg_id = randomUUID();
  first.send(JSON.stringify({
    type: 'message:send',
    room_slug: rooms[0].slug,
    client_msg_id,
    sender_name: 'A',
    body: '<p>Chỉ phòng bếp</p>'
  }));
  const ack = await firstEvents.waitFor((event) =>
    event.type === 'message:ack' && event.client_msg_id === client_msg_id
  );
  assert.equal(wasCommitted(), true);
  assert.equal(ack.message.client_msg_id, client_msg_id);
  assert.equal(ack.message.room_slug, 'bep-phuc-vu');
  assert.equal(ack.message.body_sanitized, '<p>Chỉ phòng bếp</p>');
  await sameRoomEvents.waitFor((event) =>
    event.type === 'message:new' && event.message.client_msg_id === client_msg_id
  );
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(rows.length, 1);
  assert.equal(rows[0].roomSlug, 'bep-phuc-vu');
  assert.equal(secondEvents.events.some((event) =>
    event.type === 'message:new' && event.message.client_msg_id === client_msg_id
  ), false);

  sameRoom.send(JSON.stringify({
    type: 'message:send',
    room_slug: 'bep-phuc-vu',
    client_msg_id,
    sender_name: 'A',
    body: '<p>Chỉ phòng bếp</p>'
  }));
  const retryAck = await sameRoomEvents.waitFor((event) =>
    event.type === 'message:ack' && event.client_msg_id === client_msg_id
  );
  assert.equal(retryAck.message.id, ack.message.id);
  assert.equal(rows.length, 1);

  first.send(JSON.stringify({
    type: 'message:send',
    room_slug: 'thu-ngan-quan-ly',
    client_msg_id: randomUUID(),
    sender_name: 'A',
    body: '<p>Không được phép</p>'
  }));
  assert.equal((await firstEvents.waitFor((event) =>
    event.type === 'error' && event.code === 'ROOM_NOT_JOINED'
  )).code, 'ROOM_NOT_JOINED');

  first.send(JSON.stringify({ type: 'room:leave' }));
  await firstEvents.waitFor((event) => event.type === 'room:left');
  first.send(JSON.stringify({
    type: 'message:send',
    room_slug: rooms[0].slug,
    client_msg_id: randomUUID(),
    sender_name: 'A',
    body: '<p>Sau khi rời phòng</p>'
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

  sender.send(JSON.stringify({ type: 'room:join', room_slug: rooms[0].slug }));
  peer.send(JSON.stringify({ type: 'room:join', room_slug: rooms[0].slug }));
  await Promise.all([
    senderEvents.waitFor((event) => event.type === 'room:joined'),
    peerEvents.waitFor((event) => event.type === 'room:joined')
  ]);

  const client_msg_id = randomUUID();
  sender.send(JSON.stringify({
    type: 'message:send',
    room_slug: rooms[0].slug,
    client_msg_id,
    sender_name: 'A',
    body: '<p>Không được phát khi DB lỗi</p>'
  }));

  assert.equal((await senderEvents.waitFor((event) =>
    event.type === 'error' && event.code === 'INTERNAL_SERVER_ERROR'
  )).code, 'INTERNAL_SERVER_ERROR');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(rows.length, 0);
  assert.equal(peerEvents.events.some((event) =>
    event.type === 'message:new' && event.message.client_msg_id === client_msg_id
  ), false);
});
