const express = require('express');
const router = express.Router();
const { prisma } = require('../lib/prisma');
const { uploadImage, imageUrlForUpload, deleteImage } = require('./imageUpload');
const { csrfProtectAfterUpload, requirePanelPermission } = require('../lib/authMiddleware');

// Bài 2 (RBAC): viewer chỉ đọc; editor đọc/tạo/sửa; admin thêm quyền xoá.
// Mọi route đã qua requirePanelAuth ở app.js; các thao tác ghi chặn trước khi upload/ghi DB.
router.get('/', async (req, res, next) => {
  try {
    const ingredients = await prisma.ingredient.findMany({
      include: { dishes: true },
      orderBy: { id: 'desc' }
    });
    return res.render('admin/ingredients/index', { ingredients, errors: [], formData: {} });
  } catch (error) {
    return next(error);
  }
});

router.post('/', requirePanelPermission('create'), uploadImage, csrfProtectAfterUpload, async (req, res, next) => {
  const { name, unit } = req.body;
  const imageUrl = imageUrlForUpload(req.file);
  try {
    if (!name || name.trim() === '' || !unit || unit.trim() === '') {
      await deleteImage(imageUrl);
      const ingredients = await prisma.ingredient.findMany({
        include: { dishes: true },
        orderBy: { id: 'desc' }
      });
      return res.status(400).render('admin/ingredients/index', {
        ingredients,
        errors: ['Tên nguyên liệu và Đơn vị tính không được để trống!'],
        formData: req.body
      });
    }

    await prisma.ingredient.create({
      data: { name: name.trim(), unit: unit.trim(), imageUrl }
    });
    return res.redirect(303, '/admin/ingredients');
  } catch (error) {
    await deleteImage(imageUrl);
    return next(error);
  }
});

router.get('/:id/edit', requirePanelPermission('update'), async (req, res, next) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).send('404 - ID không hợp lệ');

    const ingredient = await prisma.ingredient.findUnique({ where: { id } });
    if (!ingredient) return res.status(404).send('404 - Nguyên liệu không tồn tại');

    return res.render('admin/ingredients/edit', { ingredient, errors: [] });
  } catch (error) {
    return next(error);
  }
});

router.patch('/:id', requirePanelPermission('update'), uploadImage, csrfProtectAfterUpload, async (req, res, next) => {
  const uploadedImageUrl = imageUrlForUpload(req.file);
  const id = Number.parseInt(req.params.id, 10);
  try {
    if (!Number.isInteger(id) || id <= 0) {
      await deleteImage(uploadedImageUrl);
      return res.status(404).send('404 - ID không hợp lệ');
    }

    const existing = await prisma.ingredient.findUnique({ where: { id } });
    if (!existing) {
      await deleteImage(uploadedImageUrl);
      return res.status(404).send('404 - Nguyên liệu không tồn tại');
    }

    const { name, unit } = req.body;
    if (!name || name.trim() === '' || !unit || unit.trim() === '') {
      await deleteImage(uploadedImageUrl);
      return res.status(400).render('admin/ingredients/edit', {
        ingredient: { ...existing, name, unit },
        errors: ['Tên nguyên liệu và Đơn vị tính không được để trống!']
      });
    }

    const imageUrl = req.file
      ? uploadedImageUrl
      : req.body.removeImage === 'on'
        ? null
        : existing.imageUrl;

    await prisma.ingredient.update({
      where: { id },
      data: { name: name.trim(), unit: unit.trim(), imageUrl }
    });

    if (imageUrl !== existing.imageUrl) await deleteImage(existing.imageUrl);
    return res.redirect(303, '/admin/ingredients');
  } catch (error) {
    await deleteImage(uploadedImageUrl);
    return next(error);
  }
});

router.get('/:id/delete', requirePanelPermission('delete'), async (req, res, next) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).send('404 - ID không hợp lệ');

    const ingredient = await prisma.ingredient.findUnique({
      where: { id },
      include: { dishes: true }
    });
    if (!ingredient) return res.status(404).send('404 - Nguyên liệu không tồn tại');

    return res.render('admin/ingredients/delete-confirm', {
      ingredient,
      affectedDishes: ingredient.dishes
    });
  } catch (error) {
    return next(error);
  }
});

router.delete('/:id', requirePanelPermission('delete'), async (req, res, next) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).send('404 - ID không hợp lệ');

    const deletion = await prisma.$transaction(async (tx) => {
      const ingredient = await tx.ingredient.findUnique({
        where: { id },
        include: { dishes: { select: { id: true, imageUrl: true } } }
      });
      if (!ingredient) return null;

      if (ingredient.dishes.length > 0) {
        await tx.dish.deleteMany({
          where: { id: { in: ingredient.dishes.map((dish) => dish.id) } }
        });
      }
      await tx.ingredient.delete({ where: { id } });
      return {
        ingredientImageUrl: ingredient.imageUrl,
        dishImageUrls: ingredient.dishes.map((dish) => dish.imageUrl)
      };
    }, { isolationLevel: 'Serializable' });
    if (!deletion) return res.status(404).send('404 - Nguyên liệu không tồn tại');

    await Promise.all([
      deleteImage(deletion.ingredientImageUrl),
      ...deletion.dishImageUrls.map(deleteImage)
    ]);
    return res.redirect(303, '/admin/ingredients');
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
