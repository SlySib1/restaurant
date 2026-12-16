const express = require('express');
const { prisma } = require('../../lib/prisma');
const {
  ok,
  fail,
  parsePagination,
  parsePositiveInt,
  parseIdArray,
  isValidImageUrl
} = require('../../lib/apiHelpers');
const { requireApiAuth, optionalApiAuth } = require('../../lib/apiAuth');
const { deleteImage } = require('../imageUpload');

const router = express.Router();
const DISH_INCLUDE = { chefs: true, ingredients: true };

async function validateDishBody(body, { partial }) {
  const errors = [];
  const data = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(body, key);

  if (!partial || has('name')) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) errors.push({ field: 'name', message: 'Vui lòng nhập tên món.' });
    else if (name.length > 120) errors.push({ field: 'name', message: 'Tên món không được dài quá 120 ký tự.' });
    else data.name = name;
  }
  if (!partial || has('description')) {
    const description = body.description === undefined || body.description === null ? '' : String(body.description).trim();
    if (description.length > 2000) errors.push({ field: 'description', message: 'Mô tả quá dài.' });
    else data.description = description;
  }
  if (!partial || has('price')) {
    const price = typeof body.price === 'number' ? body.price : Number.parseFloat(body.price);
    if (!Number.isFinite(price) || price <= 0) errors.push({ field: 'price', message: 'Giá phải là số lớn hơn 0.' });
    else data.price = price;
  }
  if (!partial || has('category')) {
    const category = body.category === undefined || body.category === null ? '' : String(body.category).trim();
    if (category.length > 80) errors.push({ field: 'category', message: 'Danh mục quá dài.' });
    else data.category = category || 'Chưa phân loại';
  }
  if (!partial || has('available')) {
    if (body.available === undefined) {
      if (!partial) data.available = true;
    } else if (typeof body.available === 'boolean') {
      data.available = body.available;
    } else {
      errors.push({ field: 'available', message: 'available phải là true hoặc false.' });
    }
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

  let chefIds = null;
  if (!partial || has('chefIds')) {
    chefIds = parseIdArray(body.chefIds === undefined ? [] : body.chefIds);
    if (!chefIds) errors.push({ field: 'chefIds', message: 'chefIds phải là mảng số nguyên dương.' });
  }

  let ingredientIds = null;
  if (!partial || has('ingredientIds')) {
    ingredientIds = parseIdArray(body.ingredientIds === undefined ? [] : body.ingredientIds);
    if (!ingredientIds) errors.push({ field: 'ingredientIds', message: 'ingredientIds phải là mảng số nguyên dương.' });
  }

  if (errors.length === 0) {
    if (chefIds && chefIds.length > 0) {
      const count = await prisma.chef.count({ where: { id: { in: chefIds } } });
      if (count !== chefIds.length) errors.push({ field: 'chefIds', message: 'Có đầu bếp không tồn tại.' });
    }
    if (ingredientIds && ingredientIds.length > 0) {
      const count = await prisma.ingredient.count({ where: { id: { in: ingredientIds } } });
      if (count !== ingredientIds.length) errors.push({ field: 'ingredientIds', message: 'Có nguyên liệu không tồn tại.' });
    }
  }

  return { errors, data, chefIds, ingredientIds };
}

// GET /api/dishes: công khai, hỗ trợ tìm kiếm và phân trang.
router.get('/', optionalApiAuth, async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 6, maxLimit: 50 });
  const q = typeof (req.query && req.query.q) === 'string' ? req.query.q.trim() : '';
  const where = q ? { name: { contains: q, mode: 'insensitive' } } : {};

  const [total, items] = await Promise.all([
    prisma.dish.count({ where }),
    prisma.dish.findMany({
      where,
      include: DISH_INCLUDE,
      orderBy: { id: 'asc' },
      skip,
      take: limit
    })
  ]);

  return ok(res, 200, {
    items,
    pagination: { page, limit, total, totalPages: Math.max(Math.ceil(total / limit), 1) }
  });
});

// GET /api/dishes/:id: công khai.
router.get('/:id', optionalApiAuth, async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy món ăn.');

  const dish = await prisma.dish.findUnique({ where: { id }, include: DISH_INCLUDE });
  if (!dish) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy món ăn.');
  return ok(res, 200, { dish });
});

// Các endpoint ghi yêu cầu Bearer token của tài khoản đã kích hoạt.
router.post('/', requireApiAuth, async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const { errors, data, chefIds, ingredientIds } = await validateDishBody(body, { partial: false });
  if (errors.length > 0) {
    return fail(res, 400, 'VALIDATION_ERROR', errors[0].message, { fields: errors });
  }

  const createData = { ...data };
  if (chefIds.length > 0) createData.chefs = { connect: chefIds.map((id) => ({ id })) };
  if (ingredientIds.length > 0) createData.ingredients = { connect: ingredientIds.map((id) => ({ id })) };

  const dish = await prisma.dish.create({ data: createData, include: DISH_INCLUDE });
  return ok(res, 201, { dish });
});

router.patch('/:id', requireApiAuth, async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy món ăn.');

  const existing = await prisma.dish.findUnique({ where: { id } });
  if (!existing) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy món ăn.');

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const { errors, data, chefIds, ingredientIds } = await validateDishBody(body, { partial: true });
  if (errors.length > 0) {
    return fail(res, 400, 'VALIDATION_ERROR', errors[0].message, { fields: errors });
  }

  const updateData = { ...data };
  if (chefIds !== null) updateData.chefs = { set: chefIds.map((chefId) => ({ id: chefId })) };
  if (ingredientIds !== null) updateData.ingredients = { set: ingredientIds.map((ingredientId) => ({ id: ingredientId })) };

  const dish = await prisma.dish.update({ where: { id }, data: updateData, include: DISH_INCLUDE });
  return ok(res, 200, { dish });
});

router.delete('/:id', requireApiAuth, async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy món ăn.');

  const existing = await prisma.dish.findUnique({ where: { id } });
  if (!existing) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy món ăn.');

  await prisma.dish.delete({ where: { id } });
  await deleteImage(existing.imageUrl);
  return ok(res, 200, { message: 'Đã xoá món ăn.' });
});

module.exports = router;
