const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const multer = require('multer');
const { PrismaClient } = require('@prisma/client');
const { ApiError } = require('./api');
const {
  PhotoInputError,
  ensureStorageDirectories,
  storeUploadedPhoto,
  storePhotoVersion,
  deleteStorageKey,
  mediaPath
} = require('./photoStorage');

const prisma = new PrismaClient();
const router = express.Router();
const mediaRouter = express.Router();
const maximumUploadBytes = 20 * 1024 * 1024;
const pageSizeDefault = 24;
const pageSizeMaximum = 100;
const photoLocks = new Map();

ensureStorageDirectories().catch((error) => {
  console.error('Không thể khởi tạo kho ảnh:', error);
});

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, callback) => {
      callback(null, path.join(path.resolve(process.env.PHOTO_STORAGE_DIR || path.join(__dirname, '..', 'var', 'photo-storage')), '.incoming'));
    },
    filename: (req, file, callback) => callback(null, crypto.randomUUID())
  }),
  limits: { files: 5, fileSize: maximumUploadBytes }
}).array('images', 5);

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function sendData(res, data, status = 200) {
  return res.status(status).json({ ok: true, data });
}

function readPage(value, fallback, maximum) {
  if (value === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(String(value))) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed <= maximum ? parsed : null;
}

function readPhotoId(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function mediaUrl(photo, variant) {
  return `/media/photos/${photo.id}/v${variant.version}/${variant.width}.webp`;
}

function serializePhoto(photo) {
  const variants = photo.variants
    .filter((variant) => variant.version === photo.currentVersion)
    .sort((left, right) => left.width - right.width)
    .map((variant) => ({
      width: variant.width,
      height: variant.height,
      mimeType: variant.mimeType,
      byteSize: variant.byteSize,
      url: mediaUrl(photo, variant)
    }));
  const displayDimensions = variants[variants.length - 1] || {
    width: photo.width,
    height: photo.height
  };

  return {
    id: photo.id,
    title: photo.title,
    altText: photo.altText,
    width: displayDimensions.width,
    height: displayDimensions.height,
    sourceWidth: photo.width,
    sourceHeight: photo.height,
    currentVersion: photo.currentVersion,
    cropLeft: photo.cropLeft,
    cropTop: photo.cropTop,
    cropWidth: photo.cropWidth,
    cropHeight: photo.cropHeight,
    rotation: photo.rotation,
    flipped: photo.flipped,
    createdById: photo.createdById,
    sourceUrl: `/media/photos/${photo.id}/source.webp`,
    variants,
    createdAt: photo.createdAt,
    updatedAt: photo.updatedAt
  };
}

async function removeIncomingFiles(files) {
  await Promise.all((files || []).map(async (file) => {
    try {
      await fs.promises.unlink(file.path);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }));
}

function handleUpload(req, res, next) {
  ensureStorageDirectories()
    .then(() => upload(req, res, (error) => {
      if (!error) {
        if (!req.files?.length) {
          return res.status(400).json({
            ok: false,
            error: { code: 'VALIDATION_FAILED', message: 'Chọn từ 1 đến 5 ảnh để tải lên.' }
          });
        }
        return next();
      }

      removeIncomingFiles(req.files).catch((cleanupError) => {
        console.error('Không thể dọn tệp upload tạm:', cleanupError);
      });
      const tooLarge = error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE';
      const tooMany = error instanceof multer.MulterError && error.code === 'LIMIT_FILE_COUNT';
      return res.status(tooLarge ? 413 : 400).json({
        ok: false,
        error: {
          code: tooLarge ? 'FILE_TOO_LARGE' : 'VALIDATION_FAILED',
          message: tooLarge
            ? 'Một tệp vượt quá giới hạn nhận 20 MB của request.'
            : tooMany
              ? 'Mỗi request chỉ nhận tối đa 5 ảnh.'
              : 'Không thể nhận tệp tải lên.'
        }
      });
    }))
    .catch(next);
}

async function rememberCleanupFailures(storageKeys, originalError) {
  const failures = [];
  for (const storageKey of storageKeys) {
    try {
      await deleteStorageKey(storageKey);
    } catch (error) {
      failures.push({ storageKey, error });
    }
  }
  if (!failures.length) return;

  try {
    await prisma.photoCleanup.createMany({
      data: failures.map(({ storageKey, error }) => ({
        storageKey,
        lastError: error.message.slice(0, 1000)
      })),
      skipDuplicates: true
    });
  } catch (queueError) {
    console.error('Không thể ghi hàng đợi dọn ảnh:', {
      originalError,
      cleanupFailures: failures.map(({ storageKey, error }) => ({ storageKey, error })),
      queueError
    });
    return;
  }
  console.error('Đã lưu các key cần dọn vào PhotoCleanup:', failures.map(({ storageKey }) => storageKey));
}

async function processUploadedFile(file, createdById) {
  const photoId = crypto.randomUUID();
  const defaultTitle = path.parse(path.basename(file.originalname || 'photo')).name
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 160) || 'Ảnh mới';
  let stored;

  try {
    stored = await storeUploadedPhoto(file, photoId);
    const photo = await prisma.$transaction((tx) => tx.photo.create({
      data: {
        id: photoId,
        title: defaultTitle,
        sourceKey: stored.sourceKey,
        width: stored.width,
        height: stored.height,
        createdById,
        variants: { create: stored.variants }
      },
      include: { variants: true }
    }));
    return { ok: true, filename: file.originalname, photo: serializePhoto(photo) };
  } catch (error) {
    if (stored) {
      await rememberCleanupFailures(
        [stored.sourceKey, ...stored.variants.map((variant) => variant.storageKey)],
        error
      );
    }
    if (error instanceof PhotoInputError) {
      return { ok: false, filename: file.originalname, code: error.code, message: error.message };
    }
    console.error('Không thể lưu ảnh trong gallery:', error);
    return {
      ok: false,
      filename: file.originalname,
      code: 'PHOTO_SAVE_FAILED',
      message: 'Không thể xử lý hoặc lưu ảnh này. Các tệp tạm đã được dọn hoặc đưa vào hàng đợi dọn.'
    };
  } finally {
    await fs.promises.unlink(file.path).catch((error) => {
      if (error.code !== 'ENOENT') console.error('Không thể xóa upload tạm:', error);
    });
  }
}

router.get('/photos', asyncRoute(async (req, res) => {
  const page = readPage(req.query.page, 1, 100000);
  const pageSize = readPage(req.query.pageSize, pageSizeDefault, pageSizeMaximum);
  if (!page || !pageSize) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Trang hoặc kích thước trang không hợp lệ.');
  }

  const total = await prisma.photo.count();
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const actualPage = Math.min(page, totalPages);
  const items = total > 0
    ? await prisma.photo.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (actualPage - 1) * pageSize,
      take: pageSize,
      include: { variants: true }
    })
    : [];
  return sendData(res, {
    items: items.map(serializePhoto),
    total,
    page: actualPage,
    pageSize,
    totalPages,
    hasNextPage: page < totalPages
  });
}));

router.get('/photos/:id', asyncRoute(async (req, res) => {
  if (!readPhotoId(req.params.id)) throw new ApiError(404, 'NOT_FOUND', 'Không tìm thấy ảnh.');
  const photo = await prisma.photo.findUnique({
    where: { id: req.params.id },
    include: { variants: true }
  });
  if (!photo) throw new ApiError(404, 'NOT_FOUND', 'Không tìm thấy ảnh.');
  return sendData(res, serializePhoto(photo));
}));

router.post('/photos', handleUpload, asyncRoute(async (req, res) => {
  const results = [];
  for (const file of req.files) results.push(await processUploadedFile(file, req.auth.id));
  return sendData(res, {
    results,
    succeeded: results.filter((result) => result.ok).length,
    rejected: results.filter((result) => !result.ok).length
  });
}));

function parseOptionalText(value, field, fallback, maximumLength) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string') {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Thông tin ảnh không hợp lệ.', {
      [field]: 'Giá trị phải là văn bản.'
    });
  }
  const normalized = value.trim();
  if (normalized.length > maximumLength) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Thông tin ảnh quá dài.', {
      [field]: `Không được vượt quá ${maximumLength} ký tự.`
    });
  }
  if (field === 'title' && !normalized) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Tiêu đề không được để trống.', {
      [field]: 'Vui lòng nhập tiêu đề.'
    });
  }
  return normalized;
}

function parseIntegerField(value, name) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  throw new ApiError(400, 'VALIDATION_FAILED', 'Thông số chỉnh sửa không hợp lệ.', {
    [name]: 'Vui lòng nhập số nguyên không âm.'
  });
}

function readTransform(input, photo) {
  const transformFields = [
    'cropLeft', 'cropTop', 'cropWidth', 'cropHeight', 'rotation', 'flipped'
  ];
  const hasTransform = transformFields.some((field) =>
    Object.prototype.hasOwnProperty.call(input, field)
  );
  if (!hasTransform) return null;

  const cropFields = ['cropLeft', 'cropTop', 'cropWidth', 'cropHeight'];
  const suppliedCropFields = cropFields.filter((field) =>
    input[field] !== undefined && input[field] !== ''
  );
  let crop = null;
  if (suppliedCropFields.length > 0) {
    if (suppliedCropFields.length !== cropFields.length) {
      throw new ApiError(400, 'VALIDATION_FAILED', 'Vùng cắt chưa đầy đủ.', {
        crop: 'Cần nhập đủ tọa độ trái, trên, rộng và cao.'
      });
    }
    crop = {
      left: parseIntegerField(input.cropLeft, 'cropLeft'),
      top: parseIntegerField(input.cropTop, 'cropTop'),
      width: parseIntegerField(input.cropWidth, 'cropWidth'),
      height: parseIntegerField(input.cropHeight, 'cropHeight')
    };
    if (!crop.width || !crop.height || crop.left + crop.width > photo.width ||
        crop.top + crop.height > photo.height) {
      throw new ApiError(400, 'VALIDATION_FAILED', 'Vùng cắt nằm ngoài ảnh gốc.', {
        crop: `Vùng cắt phải nằm trong ảnh ${photo.width} × ${photo.height}.`
      });
    }
  }

  let rotation = photo.rotation;
  if (input.rotation !== undefined) {
    const parsed = typeof input.rotation === 'number'
      ? input.rotation
      : Number(input.rotation);
    if (![0, 90, 180, 270].includes(parsed)) {
      throw new ApiError(400, 'VALIDATION_FAILED', 'Góc xoay không hợp lệ.', {
        rotation: 'Chỉ chấp nhận 0, 90, 180 hoặc 270 độ.'
      });
    }
    rotation = parsed;
  }

  let flipped = photo.flipped;
  if (input.flipped !== undefined) {
    if (input.flipped === true || input.flipped === 'true') flipped = true;
    else if (input.flipped === false || input.flipped === 'false') flipped = false;
    else {
      throw new ApiError(400, 'VALIDATION_FAILED', 'Giá trị lật ảnh không hợp lệ.', {
        flipped: 'Vui lòng chọn bật hoặc tắt lật ngang.'
      });
    }
  }

  return { crop, rotation, flipped };
}

function withPhotoLock(photoId, operation) {
  const previous = photoLocks.get(photoId) || Promise.resolve();
  const current = previous.then(operation, operation);
  photoLocks.set(photoId, current);
  return current.finally(() => {
    if (photoLocks.get(photoId) === current) photoLocks.delete(photoId);
  });
}

router.patch('/photos/:id', asyncRoute(async (req, res) => {
  if (!readPhotoId(req.params.id)) throw new ApiError(404, 'NOT_FOUND', 'Không tìm thấy ảnh.');
  const photo = await withPhotoLock(req.params.id, async () => {
    const existing = await prisma.photo.findUnique({
      where: { id: req.params.id },
      include: { variants: true }
    });
    if (!existing) throw new ApiError(404, 'NOT_FOUND', 'Không tìm thấy ảnh.');

    const input = req.body || {};
    const title = parseOptionalText(input.title, 'title', existing.title, 160);
    const altText = parseOptionalText(input.altText, 'altText', existing.altText, 500);
    const transform = readTransform(input, existing);
    if (!transform) {
      return prisma.photo.update({
        where: { id: existing.id },
        data: { title, altText },
        include: { variants: true }
      });
    }

    const version = existing.currentVersion + 1;
    const versionVariants = await storePhotoVersion({
      photoId: existing.id,
      version,
      sourcePath: mediaPath(existing.sourceKey),
      crop: transform.crop,
      rotation: transform.rotation,
      flipped: transform.flipped
    });
    const oldVariants = existing.variants.filter((variant) =>
      variant.version === existing.currentVersion
    );

    try {
      return await prisma.$transaction(async (tx) => {
        const updated = await tx.photo.updateMany({
          where: { id: existing.id, currentVersion: existing.currentVersion },
          data: {
            title,
            altText,
            currentVersion: version,
            cropLeft: transform.crop?.left ?? null,
            cropTop: transform.crop?.top ?? null,
            cropWidth: transform.crop?.width ?? null,
            cropHeight: transform.crop?.height ?? null,
            rotation: transform.rotation,
            flipped: transform.flipped
          }
        });
        if (updated.count !== 1) {
          throw new ApiError(409, 'PHOTO_VERSION_CONFLICT', 'Ảnh đã được chỉnh sửa ở một request khác.');
        }
        await tx.photoVariant.createMany({
          data: versionVariants.map((variant) => ({
            ...variant,
            photoId: existing.id,
            version
          }))
        });
        if (oldVariants.length) {
          await tx.photoCleanup.createMany({
            data: oldVariants.map((variant) => ({ storageKey: variant.storageKey })),
            skipDuplicates: true
          });
          await tx.photoVariant.deleteMany({
            where: { photoId: existing.id, version: existing.currentVersion }
          });
        }
        return tx.photo.findUnique({
          where: { id: existing.id },
          include: { variants: true }
        });
      });
    } catch (error) {
      await rememberCleanupFailures(
        versionVariants.map((variant) => variant.storageKey),
        error
      );
      throw error;
    }
  });
  const cleanup = await cleanupPendingKeys();
  const failedCleanup = cleanup.filter((result) => !result.ok);
  if (failedCleanup.length) {
    throw new ApiError(
      503,
      'PHOTO_CLEANUP_PENDING',
      `Ảnh đã được cập nhật nhưng ${failedCleanup.length} tệp phiên bản cũ chưa dọn được; key đã lưu để thử lại.`
    );
  }
  return sendData(res, serializePhoto(photo));
}));

async function cleanupPendingKeys() {
  const pending = await prisma.photoCleanup.findMany({ orderBy: { id: 'asc' } });
  const results = [];
  for (const item of pending) {
    try {
      await deleteStorageKey(item.storageKey);
      await prisma.photoCleanup.delete({ where: { id: item.id } });
      results.push({ storageKey: item.storageKey, ok: true });
    } catch (error) {
      await prisma.photoCleanup.update({
        where: { id: item.id },
        data: { attempts: { increment: 1 }, lastError: error.message.slice(0, 1000) }
      });
      results.push({ storageKey: item.storageKey, ok: false });
    }
  }
  return results;
}

router.delete('/photos/:id', asyncRoute(async (req, res) => {
  if (!readPhotoId(req.params.id)) throw new ApiError(404, 'NOT_FOUND', 'Không tìm thấy ảnh.');
  await withPhotoLock(req.params.id, async () => {
    const photo = await prisma.photo.findUnique({
      where: { id: req.params.id },
      include: { variants: true }
    });
    if (!photo) throw new ApiError(404, 'NOT_FOUND', 'Không tìm thấy ảnh.');
    await prisma.$transaction(async (tx) => {
      await tx.photoCleanup.createMany({
        data: [
          { storageKey: photo.sourceKey },
          ...photo.variants.map((variant) => ({ storageKey: variant.storageKey }))
        ],
        skipDuplicates: true
      });
      await tx.photo.delete({ where: { id: photo.id } });
    });
  });

  const cleanup = await cleanupPendingKeys();
  const failed = cleanup.filter((result) => !result.ok);
  if (failed.length) {
    throw new ApiError(
      503,
      'PHOTO_CLEANUP_PENDING',
      `Ảnh đã bị gỡ khỏi gallery nhưng ${failed.length} tệp chưa dọn được; key đã lưu để thử lại.`
    );
  }
  return sendData(res, null);
}));

function streamMedia(storageKey, res, next) {
  let filePath;
  try {
    filePath = mediaPath(storageKey);
  } catch (error) {
    return next(error);
  }
  res.type('image/webp');
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.set('X-Content-Type-Options', 'nosniff');
  const stream = fs.createReadStream(filePath);
  stream.on('error', (error) => {
    if (!res.headersSent && error.code === 'ENOENT') return res.sendStatus(404);
    return next(error);
  });
  return stream.pipe(res);
}

mediaRouter.get('/photos/:id/source.webp', asyncRoute(async (req, res, next) => {
  if (!readPhotoId(req.params.id)) return res.sendStatus(404);
  const photo = await prisma.photo.findUnique({
    where: { id: req.params.id },
    select: { sourceKey: true }
  });
  if (!photo) return res.sendStatus(404);
  return streamMedia(photo.sourceKey, res, next);
}));

mediaRouter.get('/photos/:id/v:version/:width.webp', asyncRoute(async (req, res, next) => {
  if (!readPhotoId(req.params.id)) return res.sendStatus(404);
  const version = readPage(req.params.version, 0, 100000);
  const width = readPage(req.params.width, 0, 10000);
  if (!version || !width) return res.sendStatus(404);
  const variant = await prisma.photoVariant.findUnique({
    where: { photoId_version_width: {
      photoId: req.params.id,
      version,
      width
    } },
    select: { storageKey: true }
  });
  if (!variant) return res.sendStatus(404);
  return streamMedia(variant.storageKey, res, next);
}));

module.exports = { router, mediaRouter, cleanupPendingKeys };
