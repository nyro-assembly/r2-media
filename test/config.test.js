import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, describeConfig, parseEnvFile, ConfigError } from '../src/config.js';

const SECRET = 'test-secret-value-that-must-never-print-0000';
const ACCESS = 'test-access-key-id-must-not-print';

function emptyHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'r2m-home-'));
}

const FULL = {
  R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
  R2_ACCESS_KEY_ID: ACCESS,
  R2_SECRET_ACCESS_KEY: SECRET,
  R2_BUCKET: 'gmusic-media',
  R2_PUBLIC_URL: 'https://media.example.org/',
};

test('environment variables alone are enough; endpoint derives from the account id', () => {
  const { config, file } = loadConfig({ env: FULL, home: emptyHome() });
  assert.equal(file, null);
  assert.equal(config.endpoint, 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com');
  assert.equal(config.publicUrl, 'https://media.example.org');
});

test('the gmtermux #141 file and its variable names work unchanged', () => {
  const home = emptyHome();
  const dir = path.join(home, '.config', 'gbravo');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'r2.env'),
    [
      '# comment',
      'R2_ENDPOINT=https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com',
      `R2_ACCESS_KEY=${ACCESS}`,
      `R2_SECRET_KEY="${SECRET}"`,
      'R2_BUCKET=gmtermux',
      'R2_PUBLIC_URL=https://pub-0000.r2.dev',
      'R2_THRESHOLD_MB=5',
    ].join('\n'),
    { mode: 0o600 },
  );
  const loaded = loadConfig({ env: {}, home });
  assert.equal(loaded.config.secretAccessKey, SECRET);
  assert.equal(loaded.config.bucket, 'gmtermux');
  assert.deepEqual(loaded.warnings, []);
});

test('environment wins over the file; R2_MEDIA_ENV_FILE picks the file', () => {
  const home = emptyHome();
  const file = path.join(home, 'custom.env');
  fs.writeFileSync(file, Object.entries(FULL).map(([k, v]) => `${k}=${v}`).join('\n'), { mode: 0o600 });
  const { config, sources } = loadConfig({ env: { R2_MEDIA_ENV_FILE: file, R2_BUCKET: 'other' }, home });
  assert.equal(config.bucket, 'other');
  assert.equal(sources.bucket, 'env R2_BUCKET');
  assert.equal(sources.secretAccessKey, 'file R2_SECRET_ACCESS_KEY');
});

test('a file others can read raises a warning', () => {
  const home = emptyHome();
  const file = path.join(home, 'loose.env');
  fs.writeFileSync(file, Object.entries(FULL).map(([k, v]) => `${k}=${v}`).join('\n'));
  fs.chmodSync(file, 0o644);
  const { warnings } = loadConfig({ env: { R2_MEDIA_ENV_FILE: file }, home });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /chmod 600/);
});

test('missing values are named, values never shown', () => {
  try {
    loadConfig({ env: { R2_SECRET_ACCESS_KEY: SECRET }, home: emptyHome() });
    assert.fail('should throw');
  } catch (e) {
    assert.ok(e instanceof ConfigError);
    assert.match(e.message, /R2_ACCOUNT_ID/);
    assert.match(e.message, /R2_BUCKET/);
    assert.match(e.message, /R2_ACCESS_KEY_ID/);
    assert.ok(!e.message.includes(SECRET));
  }
});

test('a dry run needs no credentials', () => {
  const env = { ...FULL };
  delete env.R2_ACCESS_KEY_ID;
  delete env.R2_SECRET_ACCESS_KEY;
  assert.doesNotThrow(() => loadConfig({ env, home: emptyHome(), requireCredentials: false }));
});

test('plain http is refused except on loopback', () => {
  assert.throws(() => loadConfig({ env: { ...FULL, R2_PUBLIC_URL: 'http://media.example.org' }, home: emptyHome() }), /https/);
  assert.doesNotThrow(() => loadConfig({ env: { ...FULL, R2_ENDPOINT: 'http://127.0.0.1:9000' }, home: emptyHome() }));
});

test('describeConfig hides credentials and shortens the account id', () => {
  const text = describeConfig(loadConfig({ env: FULL, home: emptyHome() }));
  assert.ok(!text.includes(SECRET));
  assert.ok(!text.includes(ACCESS));
  assert.ok(!text.includes(FULL.R2_ACCOUNT_ID));
  assert.match(text, /https:\/\/0123….r2.cloudflarestorage.com/);
  assert.match(text, /set \(hidden\)/);
});

test('parseEnvFile handles export, quotes and comments', () => {
  assert.deepEqual(parseEnvFile("export A=1\n# B=2\nC='x y'\n  D = \"z\"\nbad line"), { A: '1', C: 'x y', D: 'z' });
});
