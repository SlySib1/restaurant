const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const {
  ChatImageError,
  cleanupExpiredChatUploads,
  deleteChatImage,
  imagePath,
  storeChatImage
} = require('../chat/storage');

async function withStorageDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'restaurant-chat-image-'));
  const previousStorageDirectory = process.env.PHOTO_STORAGE_DIR;
  process.env.PHOTO_STORAGE_DIR = directory;
  t.after(async () => {
    if (previousStorageDirectory === undefined) delete process.env.PHOTO_STORAGE_DIR;
    else process.env.PHOTO_STORAGE_DIR = previousStorageDirectory;
    await fs.rm(directory, { recursive: true, force: true });
  });
  return directory;
}

test('chat images are decoded and normalized to persistent WebP', async (t) => {
  await withStorageDirectory(t);
  const source = await sharp({
    create: { width: 8, height: 6, channels: 3, background: '#2f6d46' }
  }).png().toBuffer();
  const stored = await storeChatImage(source);

  assert.equal(stored.mimeType, 'image/webp');
  assert.equal(stored.width, 8);
  assert.equal(stored.height, 6);
  assert.ok((await fs.stat(imagePath(stored.id))).size > 0);

  await deleteChatImage(stored.id);
  await assert.rejects(fs.stat(imagePath(stored.id)), { code: 'ENOENT' });
});

test('chat image validation rejects bytes that are not a decodable image', async (t) => {
  await withStorageDirectory(t);
  await assert.rejects(
    storeChatImage(Buffer.from('not an image')),
    (error) => error instanceof ChatImageError && error.code === 'INVALID_IMAGE'
  );
});

test('a forged PNG signature is rejected even when the file claims to be PNG', async (t) => {
  await withStorageDirectory(t);
  const forged = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('this payload is not a real PNG')
  ]);
  await assert.rejects(
    storeChatImage(forged),
    (error) => error instanceof ChatImageError && error.code === 'INVALID_IMAGE'
  );
});

test('expired pending uploads are removed from storage and the database', async (t) => {
  await withStorageDirectory(t);
  const source = await sharp({
    create: { width: 4, height: 4, channels: 3, background: '#ffffff' }
  }).png().toBuffer();
  const stored = await storeChatImage(source);

  const deleted = [];
  const prisma = {
    chatUpload: {
      async updateMany({ where }) {
        assert.equal(where.attachedAt, null);
        assert.equal(where.cleanupStartedAt, null);
        return { count: 1 };
      },
      async findMany({ where }) {
        assert.equal(where.attachedAt, null);
        return [{ id: stored.id }];
      },
      async deleteMany({ where }) {
        deleted.push(where.id);
        return { count: 1 };
      }
    }
  };

  const result = await cleanupExpiredChatUploads(prisma);
  assert.equal(result.deleted, 1);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(deleted, [stored.id]);
  await assert.rejects(fs.stat(imagePath(stored.id)), { code: 'ENOENT' });
});
