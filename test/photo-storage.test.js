const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const sharp = require('sharp');
const {
  PhotoInputError,
  inspectImage,
  storeUploadedPhoto,
  storePhotoVersion,
  deleteStorageKey,
  mediaPath
} = require('../routes/photoStorage');

test('normalizes EXIF orientation, creates bounded WebP variants, and edits from the source', async (context) => {
  const previousStorage = process.env.PHOTO_STORAGE_DIR;
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'restaurant-gallery-'));
  process.env.PHOTO_STORAGE_DIR = storage;
  const incoming = path.join(storage, 'incoming.jpg');
  context.after(async () => {
    if (previousStorage === undefined) delete process.env.PHOTO_STORAGE_DIR;
    else process.env.PHOTO_STORAGE_DIR = previousStorage;
    await fs.rm(storage, { recursive: true, force: true });
  });

  await sharp({
    create: { width: 160, height: 80, channels: 3, background: '#ce6c42' }
  }).jpeg().withMetadata({ orientation: 6 }).toFile(incoming);

  const photoId = crypto.randomUUID();
  const stored = await storeUploadedPhoto({
    path: incoming,
    size: (await fs.stat(incoming)).size
  }, photoId);
  assert.deepEqual([stored.width, stored.height], [80, 160]);
  assert.equal(stored.variants.length, 1);
  assert.equal(stored.variants[0].width, 80);
  assert.equal(stored.variants[0].version, 1);

  const sourcePath = mediaPath(stored.sourceKey);
  const sourceMetadata = await sharp(await fs.readFile(sourcePath)).metadata();
  assert.equal(sourceMetadata.format, 'webp');
  assert.equal(sourceMetadata.orientation, undefined);
  assert.equal(sourceMetadata.exif, undefined);

  const variants = await storePhotoVersion({
    photoId,
    version: 2,
    sourcePath,
    crop: { left: 0, top: 0, width: 40, height: 80 },
    rotation: 90,
    flipped: true
  });
  assert.equal(variants.length, 1);
  assert.deepEqual([variants[0].width, variants[0].height], [80, 40]);

  const pngPath = path.join(storage, 'wide.png');
  await sharp({
    create: { width: 1700, height: 900, channels: 4, background: '#315d42' }
  }).png().toFile(pngPath);
  const pngId = crypto.randomUUID();
  const pngPhoto = await storeUploadedPhoto({
    path: pngPath,
    size: (await fs.stat(pngPath)).size
  }, pngId);
  assert.deepEqual(pngPhoto.variants.map((variant) => variant.width), [480, 960, 1600]);
  assert.ok(pngPhoto.variants.every((variant) => variant.version === 1));
  assert.ok(pngPhoto.variants.every((variant) => variant.height > 0 && variant.byteSize > 0));

  const fakeImage = path.join(storage, 'fake.jpg');
  await fs.writeFile(fakeImage, 'not an image');
  await assert.rejects(
    inspectImage(fakeImage, 12),
    (error) => error instanceof PhotoInputError && error.code === 'INVALID_IMAGE'
  );
  await assert.rejects(
    inspectImage(incoming, 10 * 1024 * 1024 + 1),
    (error) => error instanceof PhotoInputError && error.code === 'FILE_TOO_LARGE'
  );

  for (const key of [
    stored.sourceKey,
    ...stored.variants.map((variant) => variant.storageKey),
    ...variants.map((variant) => variant.storageKey),
    pngPhoto.sourceKey,
    ...pngPhoto.variants.map((variant) => variant.storageKey)
  ]) {
    await deleteStorageKey(key);
    await assert.rejects(fs.access(mediaPath(key)));
  }
});

test('strips GPS EXIF, rejects incomplete and oversized images, and persists files on disk', async (context) => {
  const previousStorage = process.env.PHOTO_STORAGE_DIR;
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'restaurant-gallery-limits-'));
  process.env.PHOTO_STORAGE_DIR = storage;
  context.after(async () => {
    if (previousStorage === undefined) delete process.env.PHOTO_STORAGE_DIR;
    else process.env.PHOTO_STORAGE_DIR = previousStorage;
    await fs.rm(storage, { recursive: true, force: true });
  });

  const gpsImage = path.join(storage, 'gps.jpg');
  await sharp({
    create: { width: 40, height: 24, channels: 3, background: '#456789' }
  }).jpeg().withExif({
    IFD3: {
      GPSLatitudeRef: 'N',
      GPSLatitude: '10/1 20/1 30/1',
      GPSLongitudeRef: 'E',
      GPSLongitude: '106/1 40/1 50/1'
    }
  }).toFile(gpsImage);
  assert.ok((await sharp(gpsImage).metadata()).exif);

  const photoId = crypto.randomUUID();
  const stored = await storeUploadedPhoto({
    path: gpsImage,
    size: (await fs.stat(gpsImage)).size
  }, photoId);
  for (const key of [stored.sourceKey, ...stored.variants.map((variant) => variant.storageKey)]) {
    assert.match(key, /^photos\//);
    assert.equal(path.isAbsolute(key), false);
  }
  const storedSource = path.join(storage, ...stored.sourceKey.split('/'));
  const normalizedMetadata = await sharp(await fs.readFile(storedSource)).metadata();
  assert.equal(normalizedMetadata.format, 'webp');
  assert.equal(normalizedMetadata.exif, undefined);

  const modulePath = require.resolve('../routes/photoStorage');
  delete require.cache[modulePath];
  const restartedStorage = require('../routes/photoStorage');
  assert.equal(
    (await sharp(await fs.readFile(restartedStorage.mediaPath(stored.sourceKey))).metadata()).format,
    'webp'
  );

  const incompleteImage = path.join(storage, 'incomplete.jpg');
  const originalBytes = await fs.readFile(gpsImage);
  await fs.writeFile(incompleteImage, originalBytes.subarray(0, originalBytes.length - 2));
  const incompleteId = crypto.randomUUID();
  await assert.rejects(storeUploadedPhoto({
    path: incompleteImage,
    size: (await fs.stat(incompleteImage)).size
  }, incompleteId));
  await assert.rejects(fs.access(path.join(storage, 'photos', incompleteId)));
  assert.deepEqual(await fs.readdir(path.join(storage, '.staging')), []);

  const maximumImageBytes = 10 * 1024 * 1024;
  const oversizedImage = path.join(storage, 'oversized.jpg');
  await fs.writeFile(oversizedImage, Buffer.concat([
    originalBytes,
    Buffer.alloc(maximumImageBytes + 1 - originalBytes.length)
  ]));
  const oversizedSize = (await fs.stat(oversizedImage)).size;
  await assert.rejects(
    inspectImage(oversizedImage, oversizedSize),
    (error) => error instanceof PhotoInputError && error.code === 'FILE_TOO_LARGE'
  );

  const oversizedPixels = path.join(storage, 'oversized-pixels.png');
  await sharp({
    create: { width: 10000, height: 5000, channels: 3, background: '#213141' }
  }).png().toFile(oversizedPixels);
  const pixelFileSize = (await fs.stat(oversizedPixels)).size;
  await assert.rejects(
    inspectImage(oversizedPixels, pixelFileSize),
    (error) => error instanceof PhotoInputError && error.code === 'IMAGE_PIXEL_LIMIT'
  );

  for (const key of [stored.sourceKey, ...stored.variants.map((variant) => variant.storageKey)]) {
    await deleteStorageKey(key);
    await assert.rejects(fs.access(restartedStorage.mediaPath(key)));
  }
});
