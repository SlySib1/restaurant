require('dotenv').config({ path: ['.env.local', '.env'] });

const readline = require('readline');
const prisma = require('../auth/prisma');
const { ensureAccessControl } = require('../auth/access');
const {
  normalizeEmail,
  hashPassword,
  encryptSecret,
  generateTotpSecret,
  totpUri,
  validateAuthConfiguration
} = require('../auth/security');

function question(prompt) {
  const interfaceInstance = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });
  return new Promise((resolve) => {
    interfaceInstance.question(prompt, (answer) => {
      interfaceInstance.close();
      resolve(answer);
    });
  });
}

function questionHidden(prompt) {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
    throw new Error('Run auth:bootstrap-admin in an interactive terminal so the password is not echoed.');
  }
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    let value = '';
    const finish = (error) => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\n');
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk) => {
      for (const character of chunk.toString('utf8')) {
        if (character === '\u0003') return finish(new Error('Bootstrap cancelled.'));
        if (character === '\r' || character === '\n') return finish();
        if (character === '\u0008' || character === '\u007f') {
          if (value.length) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        if (character >= ' ') {
          value += character;
          process.stdout.write('*');
        }
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
    process.stdout.write(prompt);
  });
}

async function main() {
  validateAuthConfiguration();
  await ensureAccessControl();
  const existingAdmin = await prisma.userRole.findFirst({
    where: { role: { name: 'admin' }, user: { isActive: true } }
  });
  if (existingAdmin) throw new Error('An active administrator already exists; bootstrap is one-time only.');

  const email = normalizeEmail(await question('Admin email: '));
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Enter a valid email address.');
  }
  const password = await questionHidden('Admin password (12–128 characters): ');
  const confirmation = await questionHidden('Confirm password: ');
  if (password.length < 12 || password.length > 128 || password.trim() !== password) {
    throw new Error('Password must be 12–128 characters with no leading or trailing whitespace.');
  }
  if (password !== confirmation) throw new Error('Passwords do not match.');

  const role = await prisma.role.findUnique({ where: { name: 'admin' } });
  if (!role) throw new Error('Admin role was not initialized.');
  const secret = generateTotpSecret();
  const passwordHash = await hashPassword(password);
  const user = await prisma.$transaction(async (tx) => {
    const activeAdmin = await tx.userRole.findFirst({
      where: { role: { name: 'admin' }, user: { isActive: true } }
    });
    if (activeAdmin) throw new Error('An active administrator already exists; bootstrap is one-time only.');
    const existingUser = await tx.user.findUnique({ where: { email } });
    if (existingUser) throw new Error('That email is already registered. Use another address.');
    return tx.user.create({
      data: {
        email,
        passwordHash,
        isActive: true,
        mfaEnabled: true,
        totpSecret: encryptSecret(secret),
        roles: { create: { role: { connect: { id: role.id } } } }
      }
    });
  }, { isolationLevel: 'Serializable', maxWait: 10000, timeout: 15000 });
  console.log(`Created administrator ${user.email}.`);
  console.log('Add this TOTP secret to an authenticator app now. It will not be shown again:');
  console.log(secret);
  console.log(totpUri(secret, user.email));
}

main()
  .catch((error) => {
    console.error('Unable to bootstrap administrator:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
