import test from 'node:test';
import './no-network.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { publishHome, retype, HOME_KEY, HOME_CACHE_CONTROL } from '../scripts/web.js';
import { CACHE_CONTROL } from '../src/store.js';
import { sha256Hex } from '../src/sigv4.js';
import { startFakeR2 } from './fake-r2.js';

const CREDS = { accessKeyId: 'fake-access-key', secretAccessKey: 'fake-secret-never-printed-000000000000' };
const BUCKET = 'gmusic-media';

async function setup(t) {
  const fake = await startFakeR2({ ...CREDS, bucket: BUCKET });
  t.after(() => fake.close());
  return { fake, config: { ...CREDS, endpoint: fake.endpoint, publicUrl: fake.publicUrl, bucket: BUCKET } };
}

function file(name, content) {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'r2m-web-')), name);
  fs.writeFileSync(p, content);
  return p;
}

test('home writes the root index.html as text/html with a short cache, and can replace it', async (t) => {
  const { fake, config } = await setup(t);
  const first = await publishHome({ config, file: file('index.html', '<!doctype html><p>one</p>') });
  assert.equal(first.key, HOME_KEY);
  assert.equal(first.replaced, false);
  let stored = fake.objects.get(HOME_KEY);
  assert.equal(stored.contentType, 'text/html; charset=utf-8');
  assert.equal(stored.cacheControl, HOME_CACHE_CONTROL);

  const second = await publishHome({ config, file: file('index.html', '<!doctype html><p>two</p>') });
  assert.equal(second.replaced, true);
  stored = fake.objects.get(HOME_KEY);
  assert.equal(stored.body.toString(), '<!doctype html><p>two</p>');
});

test('the repository home page exists and links the DeepDiver and the package', () => {
  const html = fs.readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
  assert.match(html, /notebook\.google\.com\/notebook\/b2388781-211f-420f-a16c-255e5cfd1969/);
  assert.match(html, /r2-media\/5e9b58761fdb680f\/deepdiver-r2-media-guide\.html/);
  assert.match(html, /npm install r2-media/);
  assert.match(html, /github\.com\/nyro-assembly\/r2-media/);
  assert.match(html, /npmjs\.com\/package\/r2-media/);
});

async function seedOctetStream(fake, key, bytes) {
  fake.objects.set(key, {
    body: bytes,
    contentType: 'application/octet-stream',
    sha256: sha256Hex(bytes),
    cacheControl: CACHE_CONTROL,
  });
}

test('retype sends the same bytes under the same key with the type of today', async (t) => {
  const { fake, config } = await setup(t);
  const bytes = Buffer.from('<!doctype html><title>guide</title>');
  const sha = sha256Hex(bytes);
  const key = `r2-media/${sha.slice(0, 16)}/deepdiver-r2-media-guide.html`;
  await seedOctetStream(fake, key, bytes);

  const r = await retype({ config, key, file: file('guide.html', bytes) });
  assert.equal(r.status, 'retyped');
  assert.equal(r.from, 'application/octet-stream');
  const stored = fake.objects.get(key);
  assert.equal(stored.contentType, 'text/html; charset=utf-8');
  assert.deepEqual(stored.body, bytes);
  assert.equal(stored.sha256, sha);
  assert.equal(stored.cacheControl, CACHE_CONTROL);
  const put = fake.log.find((e) => e.method === 'PUT');
  assert.ok(put.headers['if-match'], 'the PUT is conditional on the object it read');

  const again = await retype({ config, key, file: file('guide.html', bytes) });
  assert.equal(again.status, 'unchanged');
  assert.equal(fake.log.filter((e) => e.method === 'PUT').length, 1);
});

test('retype refuses other bytes, and sends nothing', async (t) => {
  const { fake, config } = await setup(t);
  const bytes = Buffer.from('<!doctype html><title>guide</title>');
  const key = `r2-media/${sha256Hex(bytes).slice(0, 16)}/guide.html`;
  await seedOctetStream(fake, key, bytes);

  await assert.rejects(retype({ config, key, file: file('guide.html', 'other bytes') }), /the key says/);
  await assert.rejects(retype({ config, key: 'index.html', file: file('index.html', bytes) }), /not a fingerprint key/);
  await assert.rejects(
    retype({ config, key: `r2-media/${sha256Hex(bytes).slice(0, 16)}/missing.html`, file: file('m.html', bytes) }),
    /no object/,
  );
  assert.equal(fake.log.filter((e) => e.method === 'PUT').length, 0);
  assert.equal(fake.objects.get(key).contentType, 'application/octet-stream');
});
