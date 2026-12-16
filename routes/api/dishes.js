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
const {
  isPanelRole,
  canRole,
  canCreateDish,
  canEditDish,
  dishEditDeniedReason,
  permissionDeniedMessage,
  DISH_STATUSES
} = require('../../lib/authz');
const { deleteImage } = require('../imageUpload');

const router = express.Router();
const DISH_INCLUDE = {
  chefs: true,
  ingredients: true,
  owner: { select: { id: true, name: true } }
};

function parseOwnerChefId(value) {
  if (value === undefined || value === null || value === '') return { value: null };
  const id = parsePositiveInt(value);
  if (!id) return { invalid: true };
  return { value: id };
}

// actor: người gọi API (req.apiUser). Chỉ admin được gửi status / chefId (chủ sở hữu);
// với role khác hai trường này bị bỏ qua hoàn toàn, không dùng để quyết định quyền.
async function validateDishBody(body, { partial, actor, db = prisma }) {
  const errors = [];
  const data = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(body, key);
  const isAdmin = actor && actor.role === 'admin';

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

  if (isAdmin && has('status')) {
    if (body.status === undefined || body.status === null || body.status === '') {
      if (!partial) data.status = 'published';
    } else if (DISH_STATUSES.includes(body.status)) {
      data.status = body.status;
    } else {
      errors.push({ field: 'status', message: 'status chỉ nhận draft hoặc published.' });
    }
  }

  if (isAdmin && has('chefId')) {
    const owner = parseOwnerChefId(body.chefId);
    if (owner.invalid) {
      errors.push({ field: 'chefId', message: 'chefId phải là số nguyên dương hoặc null.' });
    } else {
      data.chefId = owner.value;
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
      const count = await db.chef.count({ where: { id: { in: chefIds } } });
      if (count !== chefIds.length) errors.push({ field: 'chefIds', message: 'Có đầu bếp không tồn tại.' });
    }
    if (ingredientIds && ingredientIds.length > 0) {
      const count = await db.ingredient.count({ where: { id: { in: ingredientIds } } });
      if (count !== ingredientIds.length) errors.push({ field: 'ingredientIds', message: 'Có nguyên liệu không tồn tại.' });
    }
    if (data.chefId !== undefined && data.chefId !== null) {
      const ownerCount = await db.chef.count({ where: { id: data.chefId } });
      if (ownerCount !== 1) errors.push({ field: 'chefId', message: 'Đầu bếp sở hữu không tồn tại.' });
    }
  }

  return { errors, data, chefIds, ingredientIds };
}

function isPanelUser(req) {
  return Boolean(req.apiUser && isPanelRole(req.apiUser.role));
}

// GET /api/dishes: công khai. Khách chỉ thấy món published; tài khoản panel thấy cả draft.
router.get('/', optionalApiAuth, async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 6, maxLimit: 50 });
  const q = typeof (req.query && req.query.q) === 'string' ? req.query.q.trim() : '';
  const where = {};
  if (q) where.name = { contains: q, mode: 'insensitive' };
  if (!isPanelUser(req)) where.status = 'published';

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

// GET /api/dishes/:id: công khai (món draft chỉ hiện với tài khoản panel).
router.get('/:id', optionalApiAuth, async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy món ăn.');

  const dish = await prisma.dish.findUnique({ where: { id }, include: DISH_INCLUDE });
  if (!dish || (!isPanelUser(req) && dish.status !== 'published')) {
    return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy món ăn.');
  }
  return ok(res, 200, { dish });
});

// POST /api/dishes: viewer bị chặn (403). Editor cần chefId; món nhận chefId từ tài
// khoản và status = draft. Admin được chỉ định chefId/status.
router.post('/', requireApiAuth, async (req, res) => {
  const user = req.apiUser;
  if (!canCreateDish(user)) {
    return fail(
      res,
      403,
      'FORBIDDEN',
      user.role === 'editor'
        ? 'Tài khoản biên tập viên chưa được gán hồ sơ đầu bếp (chefId) nên không thể tạo món ăn.'
        : permissionDeniedMessage(user.role, 'create')
    );
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const { errors, data, chefIds, ingredientIds } = await validateDishBody(body, { partial: false, actor: user });
  if (errors.length > 0) {
    return fail(res, 400, 'VALIDATION_ERROR', errors[0].message, { fields: errors });
  }

  const createData = { ...data };
  if (user.role === 'editor') {
    // Không tin chefId/status từ body: lấy từ tài khoản và luôn là draft.
    createData.chefId = user.chefId;
    createData.status = 'draft';
  } else {
    if (createData.status === undefined) createData.status = 'published';
    if (createData.chefId === undefined) createData.chefId = null;
  }
  if (chefIds.length > 0) createData.chefs = { connect: chefIds.map((id) => ({ id })) };
  if (ingredientIds.length > 0) createData.ingredients = { connect: ingredientIds.map((id) => ({ id })) };

  const dish = await prisma.dish.create({ data: createData, include: DISH_INCLUDE });
  return ok(res, 201, { dish });
});

// PATCH /api/dishes/:id: đọc lại bản ghi trong transaction rồi mới kiểm tra RBAC + ABAC.
router.patch('/:id', requireApiAuth, async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy món ăn.');
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  // Đọc tươi user + món từ database: role/chefId/status có thể đã bị đổi sau khi mở form.
  const freshUser = await prisma.user.findUnique({
    where: { id: req.apiUser.id },
    select: { id: true, role: true, chefId: true }
  });
  const existing = await prisma.dish.findUnique({ where: { id } });
  if (!existing) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy món ăn.');
  if (!freshUser || !canRole(freshUser.role, 'update')) {
    return fail(res, 403, 'FORBIDDEN', permissionDeniedMessage(freshUser && freshUser.role, 'update'));
  }
  if (!canEditDish(freshUser, existing)) {
    return fail(res, 403, 'FORBIDDEN', dishEditDeniedReason(freshUser, existing));
  }

  const { errors, data, chefIds, ingredientIds } = await validateDishBody(body, {
    partial: true,
    actor: freshUser
  });
  if (errors.length > 0) {
    return fail(res, 400, 'VALIDATION_ERROR', errors[0].message, { fields: errors });
  }

  const updateData = { ...data };
  // Non-admin: bỏ qua status/chefId dù client có gửi trong body.
  if (freshUser.role !== 'admin') {
    delete updateData.status;
    delete updateData.chefId;
  }
  if (chefIds !== null) updateData.chefs = { set: chefIds.map((chefId) => ({ id: chefId })) };
  if (ingredientIds !== null) updateData.ingredients = { set: ingredientIds.map((ingredientId) => ({ id: ingredientId })) };

  // Editor: ghi có điều kiện — chỉ khi món vẫn draft và vẫn thuộc đầu bếp đó.
  if (freshUser.role !== 'admin') {
    const guard = await prisma.dish.updateMany({
      where: { id, status: 'draft', chefId: freshUser.chefId },
      data: {
        ...(updateData.name !== undefined ? { name: updateData.name } : {}),
        ...(updateData.description !== undefined ? { description: updateData.description } : {}),
        ...(updateData.price !== undefined ? { price: updateData.price } : {}),
        ...(updateData.category !== undefined ? { category: updateData.category } : {}),
        ...(updateData.available !== undefined ? { available: updateData.available } : {}),
        ...(Object.prototype.hasOwnProperty.call(updateData, 'imageUrl') ? { imageUrl: updateData.imageUrl } : {})
      }
    });
    if (guard.count === 0) {
      return fail(res, 403, 'FORBIDDEN', 'Món ăn vừa được thay đổi trạng thái hoặc chủ sở hữu nên yêu cầu bị từ chối. Dữ liệu không đổi.');
    }
  }

  const dish = await prisma.dish.update({ where: { id }, data: updateData, include: DISH_INCLUDE });
  return ok(res, 200, { dish });
});

// DELETE /api/dishes/:id: chỉ admin (editor/viewer → 403).
router.delete('/:id', requireApiAuth, async (req, res) => {
  const user = req.apiUser;
  if (!canRole(user.role, 'delete')) {
    return fail(res, 403, 'FORBIDDEN', permissionDeniedMessage(user.role, 'delete'));
  }
  const id = parsePositiveInt(req.params.id);
  if (!id) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy món ăn.');

  const existing = await prisma.dish.findUnique({ where: { id } });
  if (!existing) return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy món ăn.');

  await prisma.dish.delete({ where: { id } });
  await deleteImage(existing.imageUrl);
  return ok(res, 200, { message: 'Đã xoá món ăn.' });
});

module.exports = router;
