const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const maximumImageBytes = 10 * 1024 * 1024;
const maximumImagePixels = 40_000_000;
const variantWidths = [480, 960, 1600];
const supportedFormats = new Set(['jpeg', 'png', 'webp']);

class PhotoInputError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function storageRoot() {
  return path.resolve(process.env.PHOTO_STORAGE_DIR || path.join(__dirname, '..', 'var', 'photo-storage'));
}

function resolveStorageKey(storageKey) {
  if (typeof storageKey !== 'string' || storageKey.includes('\\') || path.isAbsolute(storageKey)) {
    throw new Error('Storage key không hợp lệ.');
  }
  const segments = storageKey.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error('Storage key không hợp lệ.');
  }
  const root = storageRoot();
  const resolved = path.resolve(root, ...segments);
  if (!resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error('Storage key nằm ngoài thư mục lưu trữ.');
  }
  return resolved;
}

async function ensureStorageDirectories() {
  await Promise.all([
    fs.promises.mkdir(path.join(storageRoot(), '.incoming'), { recursive: true }),
    fs.promises.mkdir(path.join(storageRoot(), '.staging'), { recursive: true }),
    fs.promises.mkdir(path.join(storageRoot(), 'photos'), { recursive: true })
  ]);
}

function sharpOptions() {
  return { failOn: 'warning', limitInputPixels: maximumImagePixels, sequentialRead: true };
}

async function inspectImage(filePath, byteSize) {
  if (byteSize > maximumImageBytes) {
    throw new PhotoInputError('FILE_TOO_LARGE', 'Ảnh vượt quá dung lượng tối đa 10 MB.');
  }

  const imageBuffer = await fs.promises.readFile(filePath);
  let metadata;
  try {
    metadata = await sharp(imageBuffer, sharpOptions()).metadata();
  } catch (error) {
    if (/pixel limit|exceed(?:s|ing)? .*pixel/i.test(error.message)) {
      throw new PhotoInputError('IMAGE_PIXEL_LIMIT', 'Ảnh vượt quá giới hạn 40 triệu pixel.');
    }
    throw new PhotoInputError('INVALID_IMAGE', 'Tệp không phải ảnh hoàn chỉnh hoặc bị hỏng.');
  }

  if (!supportedFormats.has(metadata.format)) {
    throw new PhotoInputError('UNSUPPORTED_IMAGE', 'Chỉ chấp nhận ảnh JPEG, PNG hoặc WebP.');
  }
  if (!metadata.width || !metadata.height ||
      metadata.width * metadata.height > maximumImagePixels) {
    throw new PhotoInputError('IMAGE_PIXEL_LIMIT', 'Ảnh vượt quá giới hạn 40 triệu pixel.');
  }
  return metadata;
}

async function createVariants(masterPath, versionDirectory) {
  const masterBuffer = await fs.promises.readFile(masterPath);
  const sourceMetadata = await sharp(masterBuffer, sharpOptions()).metadata();
  const widths = [...new Set(variantWidths.map((width) => Math.min(width, sourceMetadata.width)))];
  const variants = [];

  for (const width of widths) {
    const outputPath = path.join(versionDirectory, `${width}.webp`);
    const info = await sharp(masterBuffer, sharpOptions())
      .resize({ width, withoutEnlargement: true })
      .webp({ quality: 82, effort: 4 })
      .toFile(outputPath);
    variants.push({
      width: info.width,
      height: info.height,
      byteSize: info.size
    });
  }

  return variants;
}

async function storeUploadedPhoto(file, photoId) {
  await ensureStorageDirectories();
  await inspectImage(file.path, file.size);
  const root = storageRoot();
  const stagingDirectory = path.join(root, '.staging', crypto.randomUUID());
  const photoDirectory = path.join(root, 'photos', photoId);
  const versionDirectory = path.join(stagingDirectory, 'v1');
  await fs.promises.mkdir(versionDirectory, { recursive: true });

  try {
    const sourcePath = path.join(stagingDirectory, 'source.webp');
    const inputBuffer = await fs.promises.readFile(file.path);
    const sourceInfo = await sharp(inputBuffer, sharpOptions())
      .rotate()
      .webp({ quality: 92, effort: 5 })
      .toFile(sourcePath);
    if (!sourceInfo.width || !sourceInfo.height ||
        sourceInfo.width * sourceInfo.height > maximumImagePixels) {
      throw new PhotoInputError('IMAGE_PIXEL_LIMIT', 'Ảnh vượt quá giới hạn 40 triệu pixel.');
    }

    const variants = await createVariants(sourcePath, versionDirectory);
    const versionedVariants = variants.map((variant) => ({
      ...variant,
      version: 1,
      storageKey: `photos/${photoId}/v1/${variant.width}.webp`
    }));
    await fs.promises.rename(stagingDirectory, photoDirectory);
    return {
      sourceKey: `photos/${photoId}/source.webp`,
      width: sourceInfo.width,
      height: sourceInfo.height,
      variants: versionedVariants
    };
  } catch (error) {
    await fs.promises.rm(stagingDirectory, { recursive: true, force: true });
    throw error;
  }
}

async function storePhotoVersion({ photoId, version, sourcePath, crop, rotation, flipped }) {
  await ensureStorageDirectories();
  const root = storageRoot();
  const stagingDirectory = path.join(root, '.staging', crypto.randomUUID());
  const versionDirectory = path.join(stagingDirectory, `v${version}`);
  const finalDirectory = path.join(root, 'photos', photoId, `v${version}`);
  await fs.promises.mkdir(versionDirectory, { recursive: true });
  let versionDirectoryMoved = false;

  try {
    const sourceBuffer = await fs.promises.readFile(sourcePath);
    let pipeline = sharp(sourceBuffer, sharpOptions());
    if (crop) pipeline = pipeline.extract(crop);
    if (rotation) pipeline = pipeline.rotate(rotation);
    if (flipped) pipeline = pipeline.flop();
    const outputPath = path.join(stagingDirectory, 'edit-master.webp');
    await pipeline.webp({ quality: 92, effort: 5 }).toFile(outputPath);
    const variants = await createVariants(outputPath, versionDirectory);
    await fs.promises.unlink(outputPath);
    const versionedVariants = variants.map((variant) => ({
      ...variant,
      storageKey: `photos/${photoId}/v${version}/${variant.width}.webp`
    }));
    await fs.promises.mkdir(path.dirname(finalDirectory), { recursive: true });
    await fs.promises.rename(versionDirectory, finalDirectory);
    versionDirectoryMoved = true;
    await fs.promises.rm(stagingDirectory, { recursive: true, force: true });
    return versionedVariants;
  } catch (error) {
    await fs.promises.rm(stagingDirectory, { recursive: true, force: true });
    if (versionDirectoryMoved) {
      await fs.promises.rm(finalDirectory, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }
}

async function deleteStorageKey(storageKey) {
  const filePath = resolveStorageKey(storageKey);
  try {
    await fs.promises.unlink(filePath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  let directory = path.dirname(filePath);
  const root = storageRoot();
  while (directory.startsWith(`${root}${path.sep}`)) {
    try {
      await fs.promises.rmdir(directory);
    } catch (error) {
      if (error.code === 'ENOENT') {
        directory = path.dirname(directory);
        continue;
      }
      if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST') break;
      throw error;
    }
    directory = path.dirname(directory);
  }
}

function mediaPath(storageKey) {
  return resolveStorageKey(storageKey);
}

module.exports = {
  PhotoInputError,
  maximumImageBytes,
  ensureStorageDirectories,
  inspectImage,
  storeUploadedPhoto,
  storePhotoVersion,
  deleteStorageKey,
  mediaPath
};
