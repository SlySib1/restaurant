const express = require('express');
const { prisma } = require('../../lib/prisma');
const { ok, fail, parsePositiveInt, isValidImageUrl } = require('../../lib/apiHelpers');
const { requireApiAuth } = require('../../lib/apiAuth');
const { canRole, permissionDeniedMessage } = require('../../lib/authz');
const { deleteImage } = require('../imageUpload');

const router = express.Router();

// Mọi endpoint của chefs đều yêu cầu Bearer token của tài khoản đã kích hoạt.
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

function validateChefBody(body, { partial }) {
  const errors = [];
  const data = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(body, key);

  if (!partial || has('name')) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) errors.push({ field: 'name', message: 'Vui lòng nhập tên đầu bếp.' });
    else if (name.length > 120) errors.push({ field: 'name', message: 'Tên đầu bếp quá dài.' });
    else data.name = name;
  }
  if (!partial || has('specialty')) {
    const specialty = typeof body.specialty === 'string' ? body.specialty.trim() : '';
    if (!specialty) errors.push({ field: 'specialty', message: 'Vui lòng nhập chuyên môn.' });
    else if (specialty.length > 200) errors.push({ field: 'specialty', message: 'Chuyên môn quá dài.' });
    else data.specialty = specialty;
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
  const chefs = await prisma.chef.findMany({
    include: { dishes: { select: { id: true, name: true } } },
    orderBy: { id: 'asc' }
  });
  return ok(res, 200, { items: chefs });
});

router.get('/:id', async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy đầu bếp.');
  const chef = await prisma.chef.findUnique({
    where: { id },
    include: { dishes: { select: { id: true, name: true } } }
  });
  if (!chef) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy đầu bếp.');
  return ok(res, 200, { chef });
});

router.post('/', requirePermission('create'), async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const { errors, data } = validateChefBody(body, { partial: false });
  if (errors.length > 0) return fail(res, 400, 'VALIDATION_ERROR', errors[0].message, { fields: errors });
  const chef = await prisma.chef.create({ data: { ...data, imageUrl: data.imageUrl || null } });
  return ok(res, 201, { chef });
});

router.patch('/:id', requirePermission('update'), async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy đầu bếp.');
  const existing = await prisma.chef.findUnique({ where: { id } });
  if (!existing) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy đầu bếp.');

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const { errors, data } = validateChefBody(body, { partial: true });
  if (errors.length > 0) return fail(res, 400, 'VALIDATION_ERROR', errors[0].message, { fields: errors });

  const chef = await prisma.chef.update({ where: { id }, data });
  return ok(res, 200, { chef });
});

router.delete('/:id', requirePermission('delete'), async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy đầu bếp.');
  const existing = await prisma.chef.findUnique({ where: { id } });
  if (!existing) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy đầu bếp.');

  await prisma.chef.delete({ where: { id } });
  await deleteImage(existing.imageUrl);
  return ok(res, 200, { message: 'Đã xoá đầu bếp.' });
});

module.exports = router;
