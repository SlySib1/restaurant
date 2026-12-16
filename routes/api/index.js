const express = require('express');
const { fail } = require('../../lib/apiHelpers');

const router = express.Router();

// API nhận JSON; Bearer token thay cho cookie phiên nên không cần CSRF.
router.use(express.json({ limit: '100kb' }));

router.use('/auth', require('./auth'));
router.use('/dishes', require('./dishes'));
router.use('/chefs', require('./chefs'));
router.use('/ingredients', require('./ingredients'));

router.use((req, res) => {
  return fail(res, 404, 'NOT_FOUND', 'Không tìm thấy tài nguyên API.');
});

// Mọi lỗi trong API đều trả JSON, không trả HTML/stack trace.
router.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error && (error.type === 'entity.parse.failed' || (error instanceof SyntaxError && error.status === 400))) {
    return fail(res, 400, 'VALIDATION_ERROR', 'Nội dung JSON không hợp lệ.');
  }
  if (error && error.type === 'entity.too.large') {
    return fail(res, 413, 'PAYLOAD_TOO_LARGE', 'Nội dung yêu cầu quá lớn.');
  }
  console.error('Lỗi API:', error);
  return fail(res, 500, 'INTERNAL_ERROR', 'Máy chủ đang gặp sự cố. Vui lòng thử lại sau.');
});

module.exports = router;
