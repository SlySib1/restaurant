const express = require('express');
const router = express.Router();
const { prisma } = require('../lib/prisma');

// Thực đơn công khai chỉ hiện món đã xuất bản (status = published).
// Món draft (do editor tạo) chỉ hiện trong khu vực quản trị.
router.get('/', async (req, res) => {
  const { q } = req.query;
  try {
    const where = { status: 'published' };
    if (q) where.name = { contains: q, mode: 'insensitive' };
    const dishes = await prisma.dish.findMany({
      where,
      include: { chefs: true, ingredients: true },
      orderBy: { id: 'asc' }
    });
    res.render('user/dishes', { dishes, q: q || '' });
  } catch (error) {
    res.status(500).send('Lỗi máy chủ');
  }
});

// GET /dishes/:id
router.get('/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    return res.status(404).send('404 - ID không hợp lệ');
  }

  try {
    const dish = await prisma.dish.findUnique({
      where: { id },
      include: { chefs: true, ingredients: true }
    });
    if (!dish || dish.status !== 'published') {
      return res.status(404).send('404 - Món ăn không tồn tại');
    }
    res.render('user/dish-detail', { dish });
  } catch (error) {
    res.status(500).send('Lỗi máy chủ');
  }
});

module.exports = router;
