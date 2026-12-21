// Server must boot when clients.json / leads.json are absent.
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const missingFile = path.join(os.tmpdir(), 'sac-ai-missing-clients.json');
if (fs.existsSync(missingFile)) fs.unlinkSync(missingFile);

const env = {
  ...process.env,
  CLIENTS_JSON: '',
  CLIENTS_FILE: missingFile,
  CLIENT_TWILIO_NUMBER: '',
  CLIENT_OWNER_PHONE: '',
  MONGODB_URI: '',
  SKIP_SIGNATURE_CHECK: 'true',
  NODE_ENV: 'test',
  PORT: '3995',
};

const boot = spawnSync(process.execPath, ['-e', `
  const { getBiz, clients } = require('./server');
  if (getBiz('+15550001111')) throw new Error('unexpected client');
  if (Object.keys(clients).length !== 0) throw new Error('clients should be empty');
  console.log('booted-without-clients');
`], { cwd: __dirname, env, encoding: 'utf8' });

if (boot.status !== 0 || !/booted-without-clients/.test(boot.stdout)) {
  console.error(boot.stdout);
  console.error(boot.stderr);
  console.log('FAIL');
  process.exit(1);
}

const fallback = spawnSync(process.execPath, ['-e', `
  const { getBiz } = require('./server');
  const biz = getBiz('+15550002222');
  if (!biz || biz.ownerPhone !== '+15550003333') throw new Error('env fallback failed');
  console.log('env-fallback-ok');
`], {
  cwd: __dirname,
  env: {
    ...env,
    CLIENT_TWILIO_NUMBER: '+15550002222',
    CLIENT_OWNER_PHONE: '+15550003333',
    CLIENT_NAME: 'Fallback Biz',
  },
  encoding: 'utf8',
});

if (fallback.status !== 0 || !/env-fallback-ok/.test(fallback.stdout)) {
  console.error(fallback.stdout);
  console.error(fallback.stderr);
  console.log('FAIL');
  process.exit(1);
}

console.log('PASS');
