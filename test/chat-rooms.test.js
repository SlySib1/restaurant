const test = require('node:test');
const assert = require('node:assert/strict');
const { CHAT_ROOMS, ensureChatRooms } = require('../prisma/chat-rooms');

test('default chat rooms are created idempotently', async () => {
  const upserts = [];
  const prisma = {
    chatRoom: {
      async upsert(input) {
        upserts.push(input);
      }
    }
  };

  await ensureChatRooms(prisma);
  await ensureChatRooms(prisma);

  assert.equal(CHAT_ROOMS.length, 2);
  assert.deepEqual(CHAT_ROOMS.map((room) => room.slug), [
    'general', 'kitchen'
  ]);
  assert.deepEqual(upserts.map(({ where }) => where.slug), [
    'general', 'kitchen', 'general', 'kitchen'
  ]);
  assert.ok(upserts.every(({ update }) => Object.keys(update).length === 0));
  assert.ok(upserts.every(({ create }) => create.slug && create.name));
});
