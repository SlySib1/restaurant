const express = require('express');
const router = express.Router();
const { prisma } = require('../lib/prisma');
const { uploadImage, imageUrlForUpload, deleteImage } = require('./imageUpload');
const { csrfProtectAfterUpload, forbiddenPage, requirePanelPermission } = require('../lib/authMiddleware');
const { parseIds, loadDishOptions, relationsAreValid } = require('./dishRelations');
const {
  canRole,
  canCreateDish,
  canEditDish,
  dishEditDeniedReason,
  permissionDeniedMessage,
  DISH_STATUSES
} = require('../lib/authz');

// Bài 2: mọi route /admin/dishes đã đi qua requirePanelAuth (đăng nhập + role panel).
// RBAC theo hành động bằng requirePanelPermission; ABAC cho món ăn luôn kiểm tra bằng
// ảnh chụp bản ghi đọc từ database (khi mở form sửa và khi PATCH).
const DISH_INCLUDE = {
  chefs: true,
  ingredients: true,
  owner: { select: { id: true, name: true } }
};

function isAdmin(user) {
  return Boolean(user && user.role === 'admin');
}

function parseStatus(value) {
  return DISH_STATUSES.includes(value) ? value : null;
}

// Chỉ admin được gửi chefId (chủ sở hữu). Trả { invalid, value }.
function parseOwnerChefId(raw) {
  if (raw === undefined || raw === null || raw === '') return { invalid: false, value: null };
  if (!/^[1-9]\d*$/.test(String(raw))) return { invalid: true, value: null };
  const id = Number(String(raw));
  return Number.isSafeInteger(id) ? { invalid: false, value: id } : { invalid: true, value: null };
}

function loadDishes() {
  return prisma.dish.findMany({ include: DISH_INCLUDE, orderBy: { id: 'desc' } });
}

// Bản ghi món đọc tươi từ database + kiểm tra ABAC/RBAC hiện tại.
async function loadDishForEdit(user, id) {
  const dish = await prisma.dish.findUnique({ where: { id }, include: DISH_INCLUDE });
  if (!dish) return { dish: null, allowed: false };
  return { dish, allowed: canRole(user.role, 'update') && canEditDish(user, dish) };
}

// Middleware chạy TRƯỚC upload ảnh cho PATCH: chặn sớm nếu không có quyền (tránh ghi file).
async function authorizeDishEdit(req, res, next) {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).send('404 - ID không hợp lệ');
    const user = req.user;
    if (!canRole(user.role, 'update')) return forbiddenPage(res, permissionDeniedMessage(user.role, 'update'));
    const { dish, allowed } = await loadDishForEdit(user, id);
    if (!dish) return res.status(404).send('404 - Món ăn không tồn tại');
    if (!allowed) return forbiddenPage(res, dishEditDeniedReason(user, dish));
    return next();
  } catch (error) {
    return next(error);
  }
}

router.get('/', async (req, res, next) => {
  try {
    const [dishes, options] = await Promise.all([loadDishes(), loadDishOptions(prisma)]);
    return res.render('admin/dishes/index', {
      dishes,
      ...options,
      statuses: DISH_STATUSES,
      errors: [],
      formData: {},
      selectedChefIds: [],
      selectedIngredientIds: []
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/', requirePanelPermission('create'), uploadImage, csrfProtectAfterUpload, async (req, res, next) => {
  const user = req.user;
  const imageUrl = imageUrlForUpload(req.file);
  try {
    if (!canCreateDish(user)) {
      await deleteImage(imageUrl);
      return forbiddenPage(
        res,
        'Tài khoản biên tập viên chưa được gán hồ sơ đầu bếp (chefId) nên không thể tạo món ăn.'
      );
    }

    const { name, description, price, category, available } = req.body;
    const chefIds = parseIds(req.body.chefIds);
    const ingredientIds = parseIds(req.body.ingredientIds);
    const options = await loadDishOptions(prisma);
    const priceValue = Number.parseFloat(price);
    const errors = [];

    if (
      !name?.trim() ||
      !Number.isFinite(priceValue) ||
      priceValue <= 0 ||
      !relationsAreValid(chefIds, ingredientIds, options.chefs, options.ingredients)
    ) {
      errors.push('Vui lòng nhập tên, giá hợp lệ, chọn ít nhất một đầu bếp và một nguyên liệu có sẵn.');
    }

    // Giá trị mặc định do server quyết định; role/chefId/status trong form không dùng để cấp quyền.
    let ownerChefId = null;
    let status = 'published';
    if (isAdmin(user)) {
      // Admin được chọn chủ sở hữu và trạng thái.
      if (Object.prototype.hasOwnProperty.call(req.body, 'chefId')) {
        const owner = parseOwnerChefId(req.body.chefId);
        if (owner.invalid) errors.push('Đầu bếp sở hữu không hợp lệ.');
        else {
          ownerChefId = owner.value;
          if (ownerChefId !== null && !options.chefs.some((chef) => chef.id === ownerChefId)) {
            errors.push('Đầu bếp sở hữu không tồn tại.');
          }
        }
      }
      if (req.body.status !== undefined) {
        const parsed = parseStatus(req.body.status);
        if (!parsed) errors.push('Trạng thái chỉ nhận draft hoặc published.');
        else status = parsed;
      }
    } else {
      // Editor: chefId lấy từ tài khoản, status luôn là draft (bỏ qua chefId/status trong form).
      ownerChefId = user.chefId;
      status = 'draft';
    }

    if (errors.length > 0) {
      await deleteImage(imageUrl);
      return res.status(400).render('admin/dishes/index', {
        dishes: await loadDishes(),
        ...options,
        statuses: DISH_STATUSES,
        errors,
        formData: req.body,
        selectedChefIds: chefIds || [],
        selectedIngredientIds: ingredientIds || []
      });
    }

    await prisma.dish.create({
      data: {
        name: name.trim(),
        description: description?.trim() || '',
        price: priceValue,
        category: category?.trim() || 'Chưa phân loại',
        imageUrl,
        available: available === 'on',
        chefId: ownerChefId,
        status,
        chefs: { connect: chefIds.map((id) => ({ id })) },
        ingredients: { connect: ingredientIds.map((id) => ({ id })) }
      }
    });
    return res.redirect(303, '/admin/dishes');
  } catch (error) {
    await deleteImage(imageUrl);
    return next(error);
  }
});

router.get('/:id/edit', requirePanelPermission('update'), async (req, res, next) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).send('404 - ID không hợp lệ');

    const user = req.user;
    const [loaded, options] = await Promise.all([loadDishForEdit(user, id), loadDishOptions(prisma)]);
    if (!loaded.dish) return res.status(404).send('404 - Món ăn không tồn tại');
    // GET mở form sửa cũng phải qua ABAC: editor không được mở form món của người khác / món published.
    if (!loaded.allowed) return forbiddenPage(res, dishEditDeniedReason(user, loaded.dish));

    const dish = loaded.dish;
    return res.render('admin/dishes/edit', {
      dish,
      ...options,
      statuses: DISH_STATUSES,
      errors: [],
      selectedChefIds: dish.chefs.map((chef) => chef.id),
      selectedIngredientIds: dish.ingredients.map((ingredient) => ingredient.id)
    });
  } catch (error) {
    return next(error);
  }
});

router.patch(
  '/:id',
  requirePanelPermission('update'),
  authorizeDishEdit,
  uploadImage,
  csrfProtectAfterUpload,
  async (req, res, next) => {
    const uploadedImageUrl = imageUrlForUpload(req.file);
    const id = Number.parseInt(req.params.id, 10);
    try {
      const options = await loadDishOptions(prisma);
      const { name, description, price, category, available } = req.body;
      const chefIds = parseIds(req.body.chefIds);
      const ingredientIds = parseIds(req.body.ingredientIds);
      const priceValue = Number.parseFloat(price);
      const actorId = req.user.id;

      // PATCH kiểm tra lại với dữ liệu đọc tươi từ database (role, chefId, status hiện tại)
      // ngay trước khi ghi — không dùng lại giá trị đã đọc lúc mở form.
      const freshUser = await prisma.user.findUnique({
        where: { id: actorId },
        select: { id: true, role: true, chefId: true }
      });
      const existing = await prisma.dish.findUnique({
        where: { id },
        include: { chefs: true, ingredients: true }
      });

      const failResult = async (result) => {
        await deleteImage(uploadedImageUrl);
        if (result.status === 404) return res.status(404).send('404 - Món ăn không tồn tại');
        if (result.status === 403) return forbiddenPage(res, result.message);
        return res.status(400).render('admin/dishes/edit', {
          dish: {
            ...result.existing,
            name,
            description,
            price,
            category,
            available: available === 'on'
          },
          ...options,
          statuses: DISH_STATUSES,
          errors: result.errors,
          selectedChefIds: result.chefIds,
          selectedIngredientIds: result.ingredientIds
        });
      };

      if (!existing) return failResult({ status: 404 });
      if (!freshUser || !canRole(freshUser.role, 'update')) {
        return failResult({ status: 403, message: permissionDeniedMessage(freshUser && freshUser.role, 'update') });
      }
      if (!canEditDish(freshUser, existing)) {
        return failResult({ status: 403, message: dishEditDeniedReason(freshUser, existing) });
      }

      const errors = [];
      if (
        !name?.trim() ||
        !Number.isFinite(priceValue) ||
        priceValue <= 0 ||
        !relationsAreValid(chefIds, ingredientIds, options.chefs, options.ingredients)
      ) {
        errors.push('Vui lòng nhập tên, giá hợp lệ, chọn ít nhất một đầu bếp và một nguyên liệu có sẵn.');
      }

      const updateData = {
        name: name?.trim(),
        description: description?.trim() || '',
        price: priceValue,
        category: category?.trim() || 'Chưa phân loại',
        available: available === 'on'
      };

      if (freshUser.role === 'admin') {
        // Chỉ admin được đổi status và chefId (chủ sở hữu).
        if (Object.prototype.hasOwnProperty.call(req.body, 'status')) {
          const parsed = parseStatus(req.body.status);
          if (!parsed) errors.push('Trạng thái chỉ nhận draft hoặc published.');
          else updateData.status = parsed;
        }
        if (Object.prototype.hasOwnProperty.call(req.body, 'chefId')) {
          const owner = parseOwnerChefId(req.body.chefId);
          if (owner.invalid) errors.push('Đầu bếp sở hữu không hợp lệ.');
          else if (owner.value !== null && !options.chefs.some((chef) => chef.id === owner.value)) {
            errors.push('Đầu bếp sở hữu không tồn tại.');
          } else {
            updateData.chefId = owner.value;
          }
        }
      }
      // Editor: mọi trường status/chefId gửi lên bị bỏ qua; giữ nguyên giá trị trong database.

      if (errors.length > 0) {
        return failResult({
          status: 400,
          errors,
          existing,
          chefIds: chefIds || existing.chefs.map((chef) => chef.id),
          ingredientIds: ingredientIds || existing.ingredients.map((ingredient) => ingredient.id)
        });
      }

      const imageUrl = req.file
        ? uploadedImageUrl
        : req.body.removeImage === 'on'
          ? null
          : existing.imageUrl;

      updateData.imageUrl = imageUrl;
      updateData.chefs = { set: chefIds.map((chefId) => ({ id: chefId })) };
      updateData.ingredients = { set: ingredientIds.map((ingredientId) => ({ id: ingredientId })) };

      // Ghi có điều kiện cho editor: chỉ cập nhật nếu món vẫn draft và vẫn thuộc đầu bếp đó.
      // Nếu trạng thái/chủ sở hữu vừa bị đổi giữa kiểm tra và ghi → không có dòng nào đổi (403).
      if (freshUser.role !== 'admin') {
        const guard = await prisma.dish.updateMany({
          where: { id, status: 'draft', chefId: freshUser.chefId },
          data: {
            name: updateData.name,
            description: updateData.description,
            price: updateData.price,
            category: updateData.category,
            available: updateData.available,
            imageUrl: updateData.imageUrl
          }
        });
        if (guard.count === 0) {
          return failResult({ status: 403, message: 'Món ăn vừa được thay đổi trạng thái hoặc chủ sở hữu nên yêu cầu bị từ chối. Dữ liệu không đổi.' });
        }
      }
      const dish = await prisma.dish.update({ where: { id }, data: updateData, include: DISH_INCLUDE });
      if (dish.imageUrl !== existing.imageUrl) await deleteImage(existing.imageUrl);
      return res.redirect(303, '/admin/dishes');
    } catch (error) {
      await deleteImage(uploadedImageUrl);
      return next(error);
    }
  }
);

router.get('/:id/delete', requirePanelPermission('delete'), async (req, res, next) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).send('404 - ID không hợp lệ');

    const dish = await prisma.dish.findUnique({ where: { id } });
    if (!dish) return res.status(404).send('404 - Món ăn không tồn tại');

    return res.render('admin/dishes/delete-confirm', { dish });
  } catch (error) {
    return next(error);
  }
});

router.delete('/:id', requirePanelPermission('delete'), async (req, res, next) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).send('404 - ID không hợp lệ');

    const existing = await prisma.dish.findUnique({ where: { id } });
    if (!existing) return res.status(404).send('404 - Món ăn không tồn tại');

    await prisma.dish.delete({ where: { id } });
    await deleteImage(existing.imageUrl);
    return res.redirect(303, '/admin/dishes');
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
