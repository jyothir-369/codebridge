import crypto from 'node:crypto';
import readline from 'node:readline';
import fs from 'node:fs';

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

rl.question('Enter owner master passphrase for CodeBridge: ', async (passphrase) => {
  rl.close();
  const pass = passphrase || 'admin';

  const tokenSecret = crypto.randomBytes(32).toString('hex');
  const deviceKey = crypto.randomBytes(32).toString('hex');
  const deviceKeyHash = crypto.createHash('sha256').update(deviceKey).digest('hex');

  const salt = crypto.randomBytes(16);
  const derivedKey = crypto.pbkdf2Sync(pass, salt, 100000, 32, 'sha256');
  const ownerPassHash = `${salt.toString('hex')}:${derivedKey.toString('hex')}`;

  const devVarsContent = `# CodeBridge Secrets (.dev.vars)
TOKEN_SECRET=${tokenSecret}
OWNER_PASS_HASH=${ownerPassHash}
DEVICE_KEY_HASH=${deviceKeyHash}
`;

  fs.writeFileSync('.dev.vars', devVarsContent, 'utf8');
  console.log('Successfully generated secrets and saved to .dev.vars');
  console.log('Generated Device Secret (keep secret on your device/extension):', deviceKey);
  console.log('DEVICE_KEY_HASH saved:', deviceKeyHash);
});
