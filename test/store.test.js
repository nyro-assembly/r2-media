import test from 'node:test';
import './no-network.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMediaStore, KeyConflictError, R2Error, CACHE_CONTROL } from '../src/store.js';
import { sha256Hex } from '../src/sigv4.js';
import { startFakeR2 } from './fake-r2.js';

const CREDS = { accessKeyId: 'fake-access-key', secretAccessKey: 'fake-secret-never-printed-000000000000' };
const BUCKET = 'gmusic-media';

async function setup(t, opts = {}) {
  const fake = await startFakeR2({ ...CREDS, bucket: BUCKET, ...opts });
  t.after(() => fake.close());
  const config = { ...CREDS, endpoint: fake.endpoint, publicUrl: fake.publicUrl, bucket: BUCKET, namespace: 'sugi' };
  const store = createMediaStore({ config });
  return { fake, store, config };
}

function mediaFile(name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2m-media-'));
  const p = path.join(dir, name);
  fs.writeFileSync(p, content);
  return p;
}

test('put stores the file and returns a link built from the content hash', async (t) => {
  const { fake, store } = await setup(t);
  const bytes = Buffer.from('JamAI take one, audio bytes');
  const file = mediaFile('Prise 1.m4a', bytes);

  const r = await store.put(file);
  const sha = sha256Hex(bytes);
  assert.equal(r.status, 'stored');
  assert.equal(r.key, `sugi/${sha.slice(0, 16)}/prise-1.m4a`);
  assert.equal(r.url, `${fake.publicUrl}/sugi/${sha.slice(0, 16)}/prise-1.m4a`);
  assert.equal(r.sha256, sha);

  const stored = fake.objects.get(r.key);
  assert.deepEqual(stored.body, bytes);
  assert.equal(stored.contentType, 'audio/mp4');
  assert.equal(stored.sha256, sha);
  assert.equal(stored.cacheControl, CACHE_CONTROL);
});

test('put sends an .html page as text/html, under its fingerprint key', async (t) => {
  const { fake, store } = await setup(t);
  const bytes = Buffer.from('<!doctype html><title>guide</title>');
  const r = await store.put(mediaFile('DeepDiver guide.html', bytes));
  const sha = sha256Hex(bytes);
  assert.equal(r.key, `sugi/${sha.slice(0, 16)}/deepdiver-guide.html`);
  assert.equal(r.contentType, 'text/html; charset=utf-8');
  const stored = fake.objects.get(r.key);
  assert.equal(stored.contentType, 'text/html; charset=utf-8');
  assert.equal(stored.cacheControl, CACHE_CONTROL);
});

test('putting the same bytes again reuses the object: one PUT only, same link', async (t) => {
  const { fake, store } = await setup(t);
  const file = mediaFile('a.mp3', 'same bytes');
  const first = await store.put(file);
  const second = await store.put(file);
  assert.equal(second.status, 'reused');
  assert.equal(second.url, first.url);
  assert.equal(fake.log.filter((r) => r.method === 'PUT').length, 1);
});

test('dry run sends nothing', async (t) => {
  const { fake, store } = await setup(t);
  const r = await store.put(mediaFile('a.wav', 'x'), { dryRun: true });
  assert.equal(r.status, 'dry-run');
  assert.equal(fake.log.length, 0);
});

test('namespace and name can be given per call', async (t) => {
  const { store } = await setup(t);
  const r = await store.put(mediaFile('raw.bin', 'x'), { namespace: 'Sugi/Muse Space', name: 'Écoute.m4a', dryRun: true });
  assert.match(r.key, /^sugi\/muse-space\/[0-9a-f]{16}\/ecoute\.m4a$/);
  assert.equal(r.contentType, 'audio/mp4');
});

test('a different object at the key is never overwritten', async (t) => {
  const { fake, store } = await setup(t);
  const file = mediaFile('a.m4a', 'local bytes');
  const plan = await store.plan(file);
  fake.objects.set(plan.key, { body: Buffer.from('something else entirely'), contentType: 'audio/mp4', sha256: 'f'.repeat(64) });
  await assert.rejects(store.put(file), KeyConflictError);
  assert.equal(fake.log.filter((r) => r.method === 'PUT').length, 0);
  assert.equal(fake.objects.get(plan.key).body.toString(), 'something else entirely');
});

test('a race between HEAD and PUT ends as reused, not as an error', async (t) => {
  const { fake, store } = await setup(t);
  const bytes = Buffer.from('raced bytes');
  const file = mediaFile('r.m4a', bytes);
  fake.state.beforePut = (key) => fake.objects.set(key, { body: bytes, contentType: 'audio/mp4', sha256: sha256Hex(bytes) });
  const r = await store.put(file);
  assert.equal(r.status, 'reused');
});

test('a wrong secret surfaces the R2 error and never the secret', async (t) => {
  const { config } = await setup(t);
  const bad = createMediaStore({ config: { ...config, secretAccessKey: 'wrong-secret-also-never-printed' } });
  await assert.rejects(bad.put(mediaFile('a.m4a', 'x')), (err) => {
    assert.ok(err instanceof R2Error);
    assert.equal(err.status, 403);
    assert.ok(!err.message.includes('wrong-secret'));
    return true;
  });
  const badPut = createMediaStore({ config: { ...config, secretAccessKey: 'wrong-secret-also-never-printed' } });
  await assert.rejects(badPut.list(), (err) => err.code === 'SignatureDoesNotMatch' && !err.message.includes('wrong-secret'));
});

test('head returns null for a missing key and metadata for a present one', async (t) => {
  const { store } = await setup(t);
  assert.equal(await store.head('sugi/0000000000000000/none.m4a'), null);
  const r = await store.put(mediaFile('h.m4a', 'hello'));
  const h = await store.head(r.key);
  assert.equal(h.size, 5);
  assert.equal(h.sha256, r.sha256);
});

test('list walks every page under the namespace', async (t) => {
  const { store } = await setup(t, { pageSize: 2 });
  for (let i = 0; i < 5; i++) await store.put(mediaFile(`t${i}.m4a`, `take ${i}`));
  await store.put(mediaFile('other.m4a', 'elsewhere'), { namespace: 'other-repo' });
  const all = await store.list();
  assert.equal(all.length, 5);
  assert.ok(all.every((o) => o.key.startsWith('sugi/')));
  assert.equal((await store.list({ limit: 3 })).length, 3);
  assert.equal((await store.list({ prefix: 'other-repo/' })).length, 1);
});

test('verify: key, public link, local file, public reachability', async (t) => {
  const { fake, store } = await setup(t);
  const file = mediaFile('v.m4a', 'verify me');
  const r = await store.put(file);

  const byKey = await store.verify(r.key, { file, checkPublic: true });
  assert.equal(byKey.ok, true, JSON.stringify(byKey.checks));
  assert.deepEqual(byKey.checks.map((c) => c.name), ['exists', 'hash-in-key', 'local-file', 'public-link']);

  const byUrl = await store.verify(r.url);
  assert.equal(byUrl.ok, true);
  assert.equal(byUrl.key, r.key);

  const changed = mediaFile('v.m4a', 'verify me, edited');
  assert.equal((await store.verify(r.key, { file: changed })).ok, false);

  fake.state.publicEnabled = false;
  const offline = await store.verify(r.key, { checkPublic: true });
  assert.equal(offline.ok, false);
  assert.equal(offline.checks.find((c) => c.name === 'public-link').ok, false);
});

test('verify refuses a link outside the public origin without any request', async (t) => {
  const { fake, store } = await setup(t);
  const r = await store.verify('https://evil.example.com/sugi/x/y.m4a');
  assert.equal(r.ok, false);
  assert.equal(r.checks[0].name, 'link-origin');
  assert.equal(fake.log.length, 0);
});

test('verify reports a missing object', async (t) => {
  const { store } = await setup(t);
  const r = await store.verify('sugi/0123456789abcdef/gone.m4a');
  assert.equal(r.ok, false);
  assert.equal(r.checks[0].name, 'exists');
});

test('remove deletes and says whether something was there', async (t) => {
  const { fake, store } = await setup(t);
  const r = await store.put(mediaFile('d.m4a', 'delete me'));
  assert.deepEqual(await store.remove(r.key), { key: r.key, existed: true });
  assert.equal(fake.objects.has(r.key), false);
  assert.deepEqual(await store.remove(r.key), { key: r.key, existed: false });
});

test('a key with spaces, accents and quotes round-trips through signing and the server', async (t) => {
  const { fake, store } = await setup(t);
  const r = await store.put(mediaFile('x.m4a', 'odd key'), { namespace: "Muse Space/Prise d'été" });
  assert.equal(r.status, 'stored');
  assert.ok(fake.objects.has(r.key));
  assert.equal((await store.verify(r.url, { checkPublic: true })).ok, true);
});

test('headBucket succeeds with good credentials and fails on a wrong bucket', async (t) => {
  const { store, config } = await setup(t);
  assert.equal(await store.headBucket(), true);
  const wrong = createMediaStore({ config: { ...config, bucket: 'nope' } });
  await assert.rejects(wrong.headBucket(), R2Error);
});
