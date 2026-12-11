import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safeName, cleanNamespace, makeKey, parseKey, defaultNamespace, contentTypeFor } from '../src/keys.js';

const SHA = 'a'.repeat(8) + 'b'.repeat(8) + 'c'.repeat(48);

test('safeName strips accents, spaces and odd characters', () => {
  assert.equal(safeName('Écoute A — prise 2.M4A'), 'ecoute-a-prise-2.m4a');
  assert.equal(safeName('/some/dir/JamAI take #1 (final).wav'), 'jamai-take-1-final.wav');
  assert.equal(safeName('...'), 'file');
  assert.equal(safeName('.hidden'), 'hidden');
  assert.equal(safeName('no-extension'), 'no-extension');
});

test('safeName keeps names short', () => {
  const name = safeName('x'.repeat(300) + '.mp3');
  assert.ok(name.length <= 84);
  assert.ok(name.endsWith('.mp3'));
});

test('cleanNamespace', () => {
  assert.equal(cleanNamespace('Sugi/Muse Space'), 'sugi/muse-space');
  assert.equal(cleanNamespace('/a//b/'), 'a/b');
  assert.throws(() => cleanNamespace('///'));
});

test('makeKey puts the content hash in the key, and parseKey reads it back', () => {
  const key = makeKey({ namespace: 'Sugi', sha256: SHA, filename: 'Prise 1.m4a' });
  assert.equal(key, 'sugi/aaaaaaaabbbbbbbb/prise-1.m4a');
  assert.deepEqual(parseKey(key), { namespace: 'sugi', hash: 'aaaaaaaabbbbbbbb', name: 'prise-1.m4a' });
  assert.equal(parseKey('reality/260326140403.mp4'), null); // a gmtermux #141 key
});

test('makeKey refuses a bad hash', () => {
  assert.throws(() => makeKey({ namespace: 'x', sha256: 'nothex', filename: 'a' }));
});

test('defaultNamespace is the git repository name, else misc', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r2m-ns-'));
  const repo = path.join(root, 'My Repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'media', 'audio'), { recursive: true });
  assert.equal(defaultNamespace(path.join(repo, 'media', 'audio')), 'my-repo');
  const loose = fs.mkdtempSync(path.join(os.tmpdir(), 'r2m-loose-'));
  // tmpdir is not inside a git repo on this host; the walk ends at /
  assert.equal(defaultNamespace(loose), 'misc');
});

test('contentTypeFor', () => {
  assert.equal(contentTypeFor('a.M4A'), 'audio/mp4');
  assert.equal(contentTypeFor('a.mp3'), 'audio/mpeg');
  assert.equal(contentTypeFor('clip.webm'), 'video/webm');
  assert.equal(contentTypeFor('x.unknown'), 'application/octet-stream');
});

test('contentTypeFor labels web files so a browser renders them', () => {
  assert.equal(contentTypeFor('deepdiver-r2-media-guide.html'), 'text/html; charset=utf-8');
  assert.equal(contentTypeFor('INDEX.HTM'), 'text/html; charset=utf-8');
  assert.equal(contentTypeFor('style.css'), 'text/css; charset=utf-8');
  assert.equal(contentTypeFor('app.js'), 'text/javascript; charset=utf-8');
  assert.equal(contentTypeFor('module.mjs'), 'text/javascript; charset=utf-8');
  assert.equal(contentTypeFor('data.json'), 'application/json');
  assert.equal(contentTypeFor('feed.xml'), 'application/xml; charset=utf-8');
  assert.equal(contentTypeFor('favicon.ico'), 'image/x-icon');
});
