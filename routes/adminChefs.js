const express = require('express');
const router = express.Router();
const { prisma } = require('../lib/prisma');
const { uploadImage, imageUrlForUpload, deleteImage } = require('./imageUpload');
const { csrfProtectAfterUpload, requirePanelPermission } = require('../lib/authMiddleware');

// Bài 2 (RBAC): viewer chỉ đọc; editor đọc/tạo/sửa; admin thêm quyền xoá.
// Mọi route đã qua requirePanelAuth ở app.js; các thao tác ghi chặn trước khi upload/ghi DB.
router.get('/', async (req, res, next) => {
  try {
    const chefs = await prisma.chef.findMany({
      include: { dishes: true },
      orderBy: { id: 'desc' }
    });
    return res.render('admin/chefs/index', { chefs, errors: [], formData: {} });
  } catch (error) {
    return next(error);
  }
});

router.post('/', requirePanelPermission('create'), uploadImage, csrfProtectAfterUpload, async (req, res, next) => {
  const { name, specialty } = req.body;
  const imageUrl = imageUrlForUpload(req.file);
  try {
    if (!name || name.trim() === '' || !specialty || specialty.trim() === '') {
      await deleteImage(imageUrl);
      const chefs = await prisma.chef.findMany({
        include: { dishes: true },
        orderBy: { id: 'desc' }
      });
      return res.status(400).render('admin/chefs/index', {
        chefs,
        errors: ['Tên đầu bếp và Chuyên môn không được để trống!'],
        formData: req.body
      });
    }

    await prisma.chef.create({
      data: { name: name.trim(), specialty: specialty.trim(), imageUrl }
    });
    return res.redirect(303, '/admin/chefs');
  } catch (error) {
    await deleteImage(imageUrl);
    return next(error);
  }
});

router.get('/:id/edit', requirePanelPermission('update'), async (req, res, next) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).send('404 - ID không hợp lệ');

    const chef = await prisma.chef.findUnique({ where: { id } });
    if (!chef) return res.status(404).send('404 - Đầu bếp không tồn tại');

    return res.render('admin/chefs/edit', { chef, errors: [] });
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

    const existing = await prisma.chef.findUnique({ where: { id } });
    if (!existing) {
      await deleteImage(uploadedImageUrl);
      return res.status(404).send('404 - Đầu bếp không tồn tại');
    }

    const { name, specialty } = req.body;
    if (!name || name.trim() === '' || !specialty || specialty.trim() === '') {
      await deleteImage(uploadedImageUrl);
      return res.status(400).render('admin/chefs/edit', {
        chef: { ...existing, name, specialty },
        errors: ['Tên đầu bếp và Chuyên môn không được để trống!']
      });
    }

    const imageUrl = req.file
      ? uploadedImageUrl
      : req.body.removeImage === 'on'
        ? null
        : existing.imageUrl;

    await prisma.chef.update({
      where: { id },
      data: { name: name.trim(), specialty: specialty.trim(), imageUrl }
    });

    if (imageUrl !== existing.imageUrl) await deleteImage(existing.imageUrl);
    return res.redirect(303, '/admin/chefs');
  } catch (error) {
    await deleteImage(uploadedImageUrl);
    return next(error);
  }
});

router.get('/:id/delete', requirePanelPermission('delete'), async (req, res, next) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).send('404 - ID không hợp lệ');

    const chef = await prisma.chef.findUnique({
      where: { id },
      include: { dishes: { include: { chefs: true } } }
    });
    if (!chef) return res.status(404).send('404 - Đầu bếp không tồn tại');

    return res.render('admin/chefs/delete-confirm', {
      chef,
      orphanDishes: chef.dishes.filter((dish) => dish.chefs.length === 1),
      retainedDishes: chef.dishes.filter((dish) => dish.chefs.length > 1)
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
      const chef = await tx.chef.findUnique({
        where: { id },
        include: { dishes: { include: { chefs: { select: { id: true } } } } }
      });
      if (!chef) return null;

      const orphanDishes = chef.dishes.filter((dish) => dish.chefs.length === 1);
      if (orphanDishes.length > 0) {
        await tx.dish.deleteMany({
          where: { id: { in: orphanDishes.map((dish) => dish.id) } }
        });
      }
      await tx.chef.delete({ where: { id } });
      return {
        chefImageUrl: chef.imageUrl,
        dishImageUrls: orphanDishes.map((dish) => dish.imageUrl)
      };
    }, { isolationLevel: 'Serializable' });
    if (!deletion) return res.status(404).send('404 - Đầu bếp không tồn tại');

    await Promise.all([
      deleteImage(deletion.chefImageUrl),
      ...deletion.dishImageUrls.map(deleteImage)
    ]);
    return res.redirect(303, '/admin/chefs');
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
