// Two bucket writes that `r2-media put` does not do, on purpose.
// This file is not in the npm package ("files" in package.json); it serves
// the media site of this repository's own bucket.
//
//   node scripts/web.js home [site/index.html]
//       Writes the bucket root object `index.html`, type text/html, short
//       cache. Its key carries no fingerprint, because the page changes.
//
//   node scripts/web.js retype <key> <file>
//       Sends the same bytes again under the same fingerprint key, with the
//       type contentTypeFor gives today. Refuses unless the file's sha256 is
//       the one in the key and the one stored with the object, and sends the
//       PUT only if the object is still the one it read (If-Match). The link
//       keeps meaning the same bytes. Written for objects stored before
//       r2-media 0.1.1, when an .html page went up as application/octet-stream.
//
// Normal puts are untouched: they still refuse to overwrite a key.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.js';
import { signRequest, encodeKeyPath, sha256Hex, EMPTY_SHA256 } from '../src/sigv4.js';
import { contentTypeFor, parseKey } from '../src/keys.js';
import { CACHE_CONTROL, R2Error } from '../src/store.js';
import { httpTransport } from '../src/transport.js';

export const HOME_KEY = 'index.html';
export const HOME_CACHE_CONTROL = 'public, max-age=300';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function request(config, transport, method, key, { headers = {}, body, payloadHash = EMPTY_SHA256 } = {}) {
  const url = `${config.endpoint}/${encodeKeyPath(config.bucket)}/${encodeKeyPath(key)}`;
  const signed = signRequest({
    method,
    url,
    headers: { ...headers, 'x-amz-content-sha256': payloadHash },
    payloadHash,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    date: new Date(),
  });
  return transport({ method, url, headers: signed.headers, body });
}

async function headObject(config, transport, key) {
  const res = await request(config, transport, 'HEAD', key);
  if (res.status === 404) return null;
  if (res.status !== 200) throw new R2Error(res.status);
  return {
    size: Number(res.headers['content-length']),
    contentType: res.headers['content-type'],
    cacheControl: res.headers['cache-control'],
    etag: res.headers.etag,
    sha256: res.headers['x-amz-meta-sha256'] || null,
  };
}

async function putBytes(config, transport, key, bytes, headers) {
  const sha256 = sha256Hex(bytes);
  const res = await request(config, transport, 'PUT', key, {
    headers: { ...headers, 'content-length': String(bytes.length), 'x-amz-meta-sha256': sha256 },
    body: bytes,
    payloadHash: sha256,
  });
  if (res.status !== 200) throw new R2Error(res.status, undefined, res.body ? res.body.toString('utf8').slice(0, 200) : '');
  return sha256;
}

export async function publishHome({ config, transport = httpTransport, file = path.join(REPO, 'site', 'index.html') }) {
  const bytes = fs.readFileSync(file);
  const before = await headObject(config, transport, HOME_KEY);
  const sha256 = await putBytes(config, transport, HOME_KEY, bytes, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': HOME_CACHE_CONTROL,
  });
  return {
    key: HOME_KEY,
    url: `${config.publicUrl}/${HOME_KEY}`,
    size: bytes.length,
    sha256,
    replaced: !!before,
  };
}

export async function retype({ config, transport = httpTransport, key, file }) {
  const parsed = parseKey(key);
  if (!parsed) throw new Error(`${key} is not a fingerprint key (<namespace>/<16 hex>/<name>)`);
  const bytes = fs.readFileSync(file);
  const sha256 = sha256Hex(bytes);
  if (!sha256.startsWith(parsed.hash)) {
    throw new Error(`${file} has sha256 ${sha256.slice(0, 16)}…, the key says ${parsed.hash}. Nothing sent.`);
  }
  const remote = await headObject(config, transport, key);
  if (!remote) throw new Error(`no object at ${key}. Nothing sent.`);
  if (remote.size !== bytes.length || (remote.sha256 && remote.sha256 !== sha256)) {
    throw new Error(`the object at ${key} is not these bytes (remote ${remote.size} bytes). Nothing sent.`);
  }
  const contentType = contentTypeFor(key);
  if (remote.contentType === contentType) {
    return { key, url: `${config.publicUrl}/${encodeKeyPath(key)}`, status: 'unchanged', contentType };
  }
  await putBytes(config, transport, key, bytes, {
    'content-type': contentType,
    'cache-control': CACHE_CONTROL,
    'if-match': remote.etag,
  });
  return {
    key,
    url: `${config.publicUrl}/${encodeKeyPath(key)}`,
    status: 'retyped',
    from: remote.contentType,
    contentType,
  };
}

async function cli(argv) {
  const [command, ...rest] = argv;
  const { config } = loadConfig();
  if (command === 'home') {
    const r = await publishHome({ config, file: rest[0] ? path.resolve(rest[0]) : undefined });
    process.stderr.write(`${r.replaced ? 'replaced' : 'stored  '} ${r.key}  ${r.size} B  sha256 ${r.sha256.slice(0, 16)}\n`);
    process.stdout.write(`${r.url}\n`);
    return 0;
  }
  if (command === 'retype' && rest.length === 2) {
    const r = await retype({ config, key: rest[0], file: path.resolve(rest[1]) });
    process.stderr.write(r.status === 'retyped' ? `retyped  ${r.from} -> ${r.contentType}\n` : `unchanged, already ${r.contentType}\n`);
    process.stdout.write(`${r.url}\n`);
    return 0;
  }
  process.stderr.write('usage: node scripts/web.js home [site/index.html]\n       node scripts/web.js retype <key> <file>\n');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  cli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`error: ${err.message}\n`);
      process.exitCode = 1;
    },
  );
}
