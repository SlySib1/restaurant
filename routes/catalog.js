const express = require('express');
const { prisma } = require('../lib/prisma');

const router = express.Router();

// Chỉ liệt kê món đã xuất bản ở trang công khai.
const PUBLISHED_DISHES = { where: { status: 'published' } };

router.get('/chefs', async (req, res, next) => {
  try {
    const chefs = await prisma.chef.findMany({
      include: { dishes: PUBLISHED_DISHES },
      orderBy: { id: 'desc' }
    });
    res.render('user/chefs', { chefs });
  } catch (error) {
    next(error);
  }
});

router.get('/ingredients', async (req, res, next) => {
  try {
    const ingredients = await prisma.ingredient.findMany({
      include: { dishes: PUBLISHED_DISHES },
      orderBy: { id: 'desc' }
    });
    res.render('user/ingredients', { ingredients });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
