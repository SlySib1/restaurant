const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { ChatImageError, deleteChatImage, imagePath, storeChatImage } = require('../chat/storage');

test('chat images are decoded and normalized to persistent WebP', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'restaurant-chat-image-'));
  const previousStorageDirectory = process.env.PHOTO_STORAGE_DIR;
  process.env.PHOTO_STORAGE_DIR = directory;
  try {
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
  } finally {
    if (previousStorageDirectory === undefined) delete process.env.PHOTO_STORAGE_DIR;
    else process.env.PHOTO_STORAGE_DIR = previousStorageDirectory;
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('chat image validation rejects bytes that are not a decodable image', async () => {
  await assert.rejects(
    storeChatImage(Buffer.from('not an image')),
    (error) => error instanceof ChatImageError && error.code === 'INVALID_IMAGE'
  );
});
