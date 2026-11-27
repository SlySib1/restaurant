const test = require('node:test');
const assert = require('node:assert/strict');
const {
  hashPassword,
  verifyPassword,
  signJwt,
  verifyJwt,
  encryptSecret,
  decryptSecret,
  generateTotpSecret,
  totpCode,
  matchingTotpStep,
  verifyTotp,
  hasPermission,
  canManageOwnedResource
} = require('../auth/security');
const { canAccessApiMutation } = require('../auth/api-middleware');

test('password hashing, signed tokens, encrypted TOTP and ownership policy', async () => {
  const previousJwtSecret = process.env.AUTH_JWT_SECRET;
  const previousEncryptionKey = process.env.AUTH_ENCRYPTION_KEY;
  process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-for-hmac';
  process.env.AUTH_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

  try {
    assert.equal(totpCode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1), '287082');
    const passwordHash = await hashPassword('a long test password');
    assert.equal(await verifyPassword('a long test password', passwordHash), true);
    assert.equal(await verifyPassword('not the password', passwordHash), false);

    const token = signJwt({ sub: 'user-id', ver: 3, mfa: true });
    assert.equal(verifyJwt(token).sub, 'user-id');
    const [header, payload, signature] = token.split('.');
    const changedSignature = `${signature[0] === 'a' ? 'b' : 'a'}${signature.slice(1)}`;
    const alteredToken = `${header}.${payload}.${changedSignature}`;
    assert.equal(verifyJwt(alteredToken), null);
    assert.equal(verifyJwt(signJwt({ sub: 'user-id' }, { expiresInSeconds: -1 })), null);

    const secret = generateTotpSecret();
    const now = 1700000000000;
    const code = totpCode(secret, Math.floor(now / 30000));
    assert.equal(verifyTotp(secret, code, now), true);
    assert.equal(matchingTotpStep(secret, code, now), Math.floor(now / 30000));
    const invalidCode = `${code[0] === '0' ? '1' : '0'}${code.slice(1)}`;
    assert.equal(verifyTotp(secret, invalidCode, now), false);
    assert.equal(decryptSecret(encryptSecret(secret)), secret);
    assert.throws(() => decryptSecret(`${encryptSecret(secret)}x`));

    const actor = {
      id: 'editor-1',
      roles: ['editor'],
      permissions: ['photos:write:own']
    };
    assert.equal(hasPermission(actor, 'photos:write:own'), true);
    assert.equal(canManageOwnedResource(actor, { createdById: 'editor-1' }, 'photos:write:own'), true);
    assert.equal(canManageOwnedResource(actor, { createdById: 'editor-2' }, 'photos:write:own'), false);
    assert.equal(canAccessApiMutation(actor, 'photos', 'POST'), true);
    assert.equal(canAccessApiMutation(actor, 'photos', 'PATCH', { createdById: 'editor-1' }), true);
    assert.equal(canAccessApiMutation(actor, 'photos', 'DELETE', { createdById: 'editor-2' }), false);
    assert.equal(canAccessApiMutation(actor, 'chefs', 'DELETE', { createdById: 'editor-1' }), false);
    assert.equal(canAccessApiMutation({
      id: 'admin-1',
      roles: ['admin'],
      permissions: ['content:write', 'content:write:own', 'photos:write', 'photos:write:own']
    }, 'chefs', 'DELETE', { createdById: 'editor-2' }), true);
  } finally {
    if (previousJwtSecret === undefined) delete process.env.AUTH_JWT_SECRET;
    else process.env.AUTH_JWT_SECRET = previousJwtSecret;
    if (previousEncryptionKey === undefined) delete process.env.AUTH_ENCRYPTION_KEY;
    else process.env.AUTH_ENCRYPTION_KEY = previousEncryptionKey;
  }
});
