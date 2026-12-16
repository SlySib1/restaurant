const express = require('express');
const path = require('path');

const router = express.Router();
const spaIndex = path.join(__dirname, '..', 'public', 'spa', 'index.html');

// Mọi đường dẫn con của /spa đều trả về cùng một trang HTML; phần định tuyến,
// route guard và gọi API (Bearer token) nằm ở public/spa/app.js.
router.get(/^\/?$/, (req, res) => res.redirect(302, '/spa/dishes'));
router.get(/.*/, (req, res) => res.sendFile(spaIndex));

module.exports = router;
