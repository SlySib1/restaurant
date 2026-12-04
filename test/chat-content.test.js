const test = require('node:test');
const assert = require('node:assert/strict');
const { isRoomSlug, normalizeDisplayName, sanitizeBody } = require('../chat/content');

test('server keeps only allowlisted formatting and safe links', () => {
  const { html } = sanitizeBody(
    '<p><strong onmouseover="alert(1)">Đậm</strong> <em>nghiêng</em> ' +
    '<a href="javascript:alert(1)">xấu</a> <a href="https://example.com/a">an toàn</a></p>' +
    '<script>alert(1)</script><img src="x" onerror="alert(1)">' +
    '<ul><li>Một</li></ul>'
  );

  assert.equal(/<script|onerror|onmouseover|javascript:/i.test(html), false);
  assert.match(html, /<strong>Đậm<\/strong>/);
  assert.match(html, /<em>nghiêng<\/em>/);
  assert.match(html, /<a>xấu<\/a>/);
  assert.match(html, /<a href="https:\/\/example\.com\/a" rel="noopener noreferrer" target="_blank">an toàn<\/a>/);
  assert.match(html, /<ul><li>Một<\/li><\/ul>/);
});

test('rejects non-string, oversized and too-long message bodies', () => {
  assert.throws(() => sanitizeBody({ ops: [{ insert: 'x' }] }), { code: 'INVALID_MESSAGE' });
  assert.throws(() => sanitizeBody('<p>' + 'x'.repeat(10001) + '</p>'), { code: 'MESSAGE_TOO_LONG' });
  assert.throws(() => sanitizeBody('<p>' + 'x'.repeat(70000) + '</p>'), { code: 'MESSAGE_TOO_LONG' });
  assert.deepEqual(sanitizeBody(''), { html: '', textLength: 0 });
});

test('validates room slugs and normalizes display names', () => {
  assert.equal(isRoomSlug('bep-phuc-vu'), true);
  assert.equal(isRoomSlug('thu-ngan-quan-ly'), true);
  assert.equal(isRoomSlug('Bep Phuc Vu'), false);
  assert.equal(isRoomSlug('../etc/passwd'), false);
  assert.equal(normalizeDisplayName('  Bếp\u0000 Nhà  '), 'Bếp Nhà');
  assert.throws(() => normalizeDisplayName(' \n '), { code: 'INVALID_DISPLAY_NAME' });
});
