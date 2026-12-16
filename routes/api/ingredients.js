const express = require('express');
const { prisma } = require('../../lib/prisma');
const { ok, fail, parsePositiveInt, isValidImageUrl } = require('../../lib/apiHelpers');
const { requireApiAuth } = require('../../lib/apiAuth');
const { canRole, permissionDeniedMessage } = require('../../lib/authz');
const { deleteImage } = require('../imageUpload');

const router = express.Router();

// Mọi endpoint của ingredients đều yêu cầu Bearer token của tài khoản đã kích hoạt.
router.use(requireApiAuth);

// RBAC: viewer chỉ đọc; editor đọc/tạo/sửa; admin thêm quyền xoá.
function requirePermission(action) {
  return (req, res, next) => {
    if (!canRole(req.apiUser && req.apiUser.role, action)) {
      return fail(res, 403, 'FORBIDDEN', permissionDeniedMessage(req.apiUser && req.apiUser.role, action));
    }
    return next();
  };
}

function validateIngredientBody(body, { partial }) {
  const errors = [];
  const data = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(body, key);

  if (!partial || has('name')) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) errors.push({ field: 'name', message: 'Vui lòng nhập tên nguyên liệu.' });
    else if (name.length > 120) errors.push({ field: 'name', message: 'Tên nguyên liệu quá dài.' });
    else data.name = name;
  }
  if (!partial || has('unit')) {
    const unit = typeof body.unit === 'string' ? body.unit.trim() : '';
    if (!unit) errors.push({ field: 'unit', message: 'Vui lòng nhập đơn vị tính.' });
    else if (unit.length > 40) errors.push({ field: 'unit', message: 'Đơn vị tính quá dài.' });
    else data.unit = unit;
  }
  if (!partial || has('imageUrl')) {
    if (body.imageUrl === undefined || body.imageUrl === null || body.imageUrl === '') {
      data.imageUrl = null;
    } else if (isValidImageUrl(body.imageUrl)) {
      data.imageUrl = body.imageUrl.trim();
    } else {
      errors.push({ field: 'imageUrl', message: 'imageUrl phải là đường dẫn /... hoặc URL http(s).' });
    }
  }
  return { errors, data };
}

router.get('/', async (req, res) => {
  const ingredients = await prisma.ingredient.findMany({
    include: { dishes: { select: { id: true, name: true } } },
    orderBy: { id: 'asc' }
  });
  return ok(res, 200, { items: ingredients });
});

router.get('/:id', async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy nguyên liệu.');
  const ingredient = await prisma.ingredient.findUnique({
    where: { id },
    include: { dishes: { select: { id: true, name: true } } }
  });
  if (!ingredient) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy nguyên liệu.');
  return ok(res, 200, { ingredient });
});

router.post('/', requirePermission('create'), async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const { errors, data } = validateIngredientBody(body, { partial: false });
  if (errors.length > 0) return fail(res, 400, 'VALIDATION_ERROR', errors[0].message, { fields: errors });
  const ingredient = await prisma.ingredient.create({ data: { ...data, imageUrl: data.imageUrl || null } });
  return ok(res, 201, { ingredient });
});

router.patch('/:id', requirePermission('update'), async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy nguyên liệu.');
  const existing = await prisma.ingredient.findUnique({ where: { id } });
  if (!existing) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy nguyên liệu.');

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const { errors, data } = validateIngredientBody(body, { partial: true });
  if (errors.length > 0) return fail(res, 400, 'VALIDATION_ERROR', errors[0].message, { fields: errors });

  const ingredient = await prisma.ingredient.update({ where: { id }, data });
  return ok(res, 200, { ingredient });
});

router.delete('/:id', requirePermission('delete'), async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy nguyên liệu.');
  const existing = await prisma.ingredient.findUnique({ where: { id } });
  if (!existing) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy nguyên liệu.');

  await prisma.ingredient.delete({ where: { id } });
  await deleteImage(existing.imageUrl);
  return ok(res, 200, { message: 'Đã xoá nguyên liệu.' });
});

module.exports = router;
