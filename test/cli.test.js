import test from 'node:test';
import './no-network.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main, parseArgs } from '../src/cli.js';
import { startFakeR2 } from './fake-r2.js';

const SECRET = 'cli-test-secret-never-printed-0000000000';
const ACCESS = 'cli-test-access-key';
const BIN = fileURLToPath(new URL('../bin/r2-media.js', import.meta.url));

function capture() {
  let text = '';
  return { write: (s) => (text += s), get text() { return text; } };
}

async function setup(t) {
  const fake = await startFakeR2({ accessKeyId: ACCESS, secretAccessKey: SECRET, bucket: 'gmusic-media' });
  t.after(() => fake.close());
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'r2m-cli-home-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'r2m-cli-repo-'));
  fs.mkdirSync(path.join(repo, '.git'));
  const env = {
    HOME: home,
    R2_ENDPOINT: fake.endpoint,
    R2_ACCESS_KEY_ID: ACCESS,
    R2_SECRET_ACCESS_KEY: SECRET,
    R2_BUCKET: 'gmusic-media',
    R2_PUBLIC_URL: fake.publicUrl,
  };
  const run = async (...argv) => {
    const stdout = capture();
    const stderr = capture();
    const code = await main(argv, { env, stdout, stderr, cwd: repo });
    for (const s of [stdout.text, stderr.text]) assert.ok(!s.includes(SECRET), 'secret printed');
    return { code, out: stdout.text, err: stderr.text };
  };
  return { fake, repo, home, env, run };
}

test('parseArgs', () => {
  assert.deepEqual(parseArgs(['put', 'a.m4a', '--namespace', 'x', '--json', '--name=b.m4a']), {
    command: 'put',
    positional: ['a.m4a'],
    flags: { namespace: 'x', json: true, name: 'b.m4a' },
  });
  assert.throws(() => parseArgs(['put', '--namespace']));
});

test('put prints only the link on stdout, so a shell can capture it', async (t) => {
  const { repo, run, fake } = await setup(t);
  fs.writeFileSync(path.join(repo, 'take.m4a'), 'audio');
  const r = await run('put', 'take.m4a');
  assert.equal(r.code, 0);
  const lines = r.out.trim().split('\n');
  assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith(`${fake.publicUrl}/${path.basename(repo).toLowerCase()}/`));
  assert.match(r.err, /^stored /);
});

test('put --record keeps the link in r2-media.jsonl, once per key; verify --all checks them', async (t) => {
  const { repo, run } = await setup(t);
  fs.writeFileSync(path.join(repo, 'a.m4a'), 'one');
  fs.writeFileSync(path.join(repo, 'b.m4a'), 'two');
  assert.equal((await run('put', 'a.m4a', 'b.m4a', '--record')).code, 0);
  assert.equal((await run('put', 'a.m4a', '--record')).code, 0);
  const lines = fs.readFileSync(path.join(repo, 'r2-media.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.deepEqual(Object.keys(lines[0]).sort(), ['at', 'contentType', 'key', 'sha256', 'size', 'source', 'url']);
  assert.equal(lines[0].source, 'a.m4a');

  const v = await run('verify', '--all', '--public');
  assert.equal(v.code, 0, v.out + v.err);
  assert.equal((v.out.match(/^ok /gm) || []).length, 2);
});

test('put --dry-run needs no credentials and records nothing', async (t) => {
  const { repo, env, fake } = await setup(t);
  delete env.R2_ACCESS_KEY_ID;
  delete env.R2_SECRET_ACCESS_KEY;
  fs.writeFileSync(path.join(repo, 'a.m4a'), 'one');
  const stdout = capture();
  const stderr = capture();
  const code = await main(['put', 'a.m4a', '--dry-run', '--record', '--json'], { env, stdout, stderr, cwd: repo });
  assert.equal(code, 0, stderr.text);
  assert.equal(JSON.parse(stdout.text)[0].status, 'dry-run');
  assert.equal(fake.log.length, 0);
  assert.equal(fs.existsSync(path.join(repo, 'r2-media.jsonl')), false);
});

test('verify fails with exit 1 when a local file no longer matches', async (t) => {
  const { repo, run } = await setup(t);
  fs.writeFileSync(path.join(repo, 'a.m4a'), 'one');
  const put = await run('put', 'a.m4a');
  fs.writeFileSync(path.join(repo, 'a.m4a'), 'one, edited');
  const v = await run('verify', put.out.trim(), '--file', 'a.m4a');
  assert.equal(v.code, 1);
  assert.match(v.out, /✗ local-file/);
});

test('rm refuses without --yes', async (t) => {
  const { repo, run, fake } = await setup(t);
  fs.writeFileSync(path.join(repo, 'a.m4a'), 'one');
  const json = JSON.parse((await run('put', 'a.m4a', '--json')).out);
  const refused = await run('rm', json[0].key);
  assert.equal(refused.code, 2);
  assert.ok(fake.objects.has(json[0].key));
  assert.equal((await run('rm', json[0].key, '--yes')).code, 0);
  assert.equal(fake.objects.has(json[0].key), false);
});

test('list prints keys under the namespace', async (t) => {
  const { repo, run } = await setup(t);
  fs.writeFileSync(path.join(repo, 'a.m4a'), 'one');
  await run('put', 'a.m4a');
  const l = await run('list');
  assert.equal(l.code, 0);
  assert.equal(l.out.trim().split('\n').length, 1);
});

test('doctor shows the configuration without credentials, and --online checks the bucket', async (t) => {
  const { run } = await setup(t);
  const d = await run('doctor');
  assert.equal(d.code, 0);
  assert.ok(!d.out.includes(ACCESS));
  assert.match(d.out, /no network call made/);
  const online = await run('doctor', '--online');
  assert.equal(online.code, 0, online.err);
  assert.match(online.out, /bucket reachable/);
});

test('missing configuration exits 2 and names what is missing', async (t) => {
  const stdout = capture();
  const stderr = capture();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'r2m-empty-'));
  const code = await main(['list'], { env: { HOME: home }, stdout, stderr, cwd: home });
  assert.equal(code, 2);
  assert.match(stderr.text, /R2_BUCKET/);
});

test('the installed bin runs: help and an offline doctor', async (t) => {
  const { env } = await setup(t);
  const runBin = (args) =>
    new Promise((resolve) => {
      execFile(process.execPath, [BIN, ...args], { env: { ...env, PATH: process.env.PATH } }, (err, stdout, stderr) =>
        resolve({ code: err ? err.code : 0, stdout, stderr }),
      );
    });
  const help = await runBin(['help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /r2-media put/);
  const doctor = await runBin(['doctor']);
  assert.equal(doctor.code, 0, doctor.stderr);
  assert.ok(!doctor.stdout.includes(SECRET));
  const bad = await runBin(['frobnicate']);
  assert.equal(bad.code, 2);
});

test('the test guard stops any https request before it leaves the machine', async () => {
  const { httpTransport } = await import('../src/transport.js');
  await assert.rejects(
    httpTransport({ method: 'GET', url: 'https://0123456789abcdef.r2.cloudflarestorage.com/bucket' }),
    /tests must stay on the local fake server/,
  );
});
