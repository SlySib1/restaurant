const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeDisplayName, sanitizeDelta } = require('../chat/content');

test('message formatting is allowlisted and unsafe links are removed', () => {
  const content = sanitizeDelta({
    ops: [
      { insert: '<script>alert(1)</script>', attributes: { bold: true, color: 'red' } },
      { insert: 'unsafe', attributes: { link: 'javascript:alert(1)' } },
      { insert: 'safe', attributes: { link: 'https://example.com' } },
      { insert: '\n', attributes: { list: 'bullet' } }
    ]
  });

  assert.deepEqual(content, {
    ops: [
      { insert: '<script>alert(1)</script>', attributes: { bold: true } },
      { insert: 'unsafe' },
      { insert: 'safe', attributes: { link: 'https://example.com/' } },
      { insert: '\n', attributes: { list: 'bullet' } }
    ]
  });
});

test('rejects embeds, oversized operations and unsupported Delta attributes', () => {
  assert.throws(
    () => sanitizeDelta({ ops: [{ insert: { image: 'data:image/svg+xml,...' } }] }),
    { code: 'INVALID_MESSAGE' }
  );
  assert.throws(
    () => sanitizeDelta({ ops: Array.from({ length: 1001 }, () => ({ insert: 'x' })) }),
    { code: 'INVALID_MESSAGE' }
  );
  assert.throws(
    () => sanitizeDelta({ ops: [{ insert: 'x'.repeat(10001) }] }),
    { code: 'MESSAGE_TOO_LONG' }
  );
});

test('normalizes display names and rejects blank names', () => {
  assert.equal(normalizeDisplayName('  Bếp\u0000 Nhà  '), 'Bếp Nhà');
  assert.throws(() => normalizeDisplayName(' \n '), { code: 'INVALID_DISPLAY_NAME' });
});
