// The media store: put a file, get its stable link; head, list, verify, remove.
// Speaks the S3-compatible API of R2 with SigV4. No dependency.

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { signRequest, buildQuery, encodeKeyPath, EMPTY_SHA256 } from './sigv4.js';
import { makeKey, parseKey, contentTypeFor, defaultNamespace, cleanNamespace } from './keys.js';
import { httpTransport } from './transport.js';

// R2 accepts a single PUT up to 5 GiB less 5 MiB. Larger files need a
// multipart upload, which this prototype does not do.
export const MAX_SINGLE_PUT = 5 * 1024 ** 3 - 5 * 1024 ** 2;

export const CACHE_CONTROL = 'public, max-age=31536000, immutable';

export class R2Error extends Error {
  constructor(status, code, message) {
    super(`R2 ${status}${code ? ' ' + code : ''}${message ? ': ' + message : ''}`);
    this.name = 'R2Error';
    this.status = status;
    this.code = code;
  }
}

export class KeyConflictError extends Error {
  constructor(key, remote, local) {
    super(
      `key ${key} already holds a different object (remote ${remote.size} bytes` +
        `${remote.sha256 ? ', sha256 ' + remote.sha256.slice(0, 16) + '…' : ''}; local ${local.size} bytes). ` +
        'Nothing was overwritten.',
    );
    this.name = 'KeyConflictError';
    this.key = key;
  }
}

function xmlUnescape(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}

function xmlTag(xml, tag) {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return m ? xmlUnescape(m[1]) : undefined;
}

function errorFrom(res) {
  const text = res.body ? res.body.toString('utf8') : '';
  return new R2Error(res.status, xmlTag(text, 'Code'), xmlTag(text, 'Message'));
}

export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    fs.createReadStream(filePath)
      .on('data', (c) => hash.update(c))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

export function createMediaStore({
  config,
  transport = httpTransport,
  now = () => new Date(),
  cwd = process.cwd(),
} = {}) {
  if (!config) throw new Error('createMediaStore needs a config (see loadConfig)');

  const namespaceDefault = config.namespace ? cleanNamespace(config.namespace) : defaultNamespace(cwd);

  function objectUrl(key) {
    const bucketPath = `/${encodeKeyPath(config.bucket)}`;
    return key === null ? `${config.endpoint}${bucketPath}` : `${config.endpoint}${bucketPath}/${encodeKeyPath(key)}`;
  }

  async function send(method, key, { query, headers = {}, body, payloadHash = EMPTY_SHA256 } = {}) {
    const qs = query ? buildQuery(query) : '';
    const url = objectUrl(key) + (qs ? `?${qs}` : '');
    const signed = signRequest({
      method,
      url,
      headers: { ...headers, 'x-amz-content-sha256': payloadHash },
      payloadHash,
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      date: now(),
    });
    return transport({ method, url, headers: signed.headers, body });
  }

  function url(key) {
    return `${config.publicUrl}/${encodeKeyPath(key)}`;
  }

  function keyFromUrl(target) {
    const prefix = `${config.publicUrl}/`;
    if (!String(target).startsWith(prefix)) return null;
    return String(target)
      .slice(prefix.length)
      .split('/')
      .map((s) => decodeURIComponent(s))
      .join('/');
  }

  async function head(key) {
    const res = await send('HEAD', key);
    if (res.status === 404) return null;
    if (res.status !== 200) throw new R2Error(res.status, res.status === 403 ? 'AccessDenied' : undefined);
    return {
      key,
      size: Number(res.headers['content-length']),
      contentType: res.headers['content-type'],
      etag: res.headers.etag,
      lastModified: res.headers['last-modified'],
      sha256: res.headers['x-amz-meta-sha256'] || null,
    };
  }

  async function headBucket() {
    const res = await send('HEAD', null);
    if (res.status !== 200) throw new R2Error(res.status, res.status === 403 ? 'AccessDenied' : res.status === 404 ? 'NoSuchBucket' : undefined);
    return true;
  }

  // Describe what a put would do, without the network.
  async function plan(filePath, { namespace, name } = {}) {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error(`${filePath} is not a file`);
    if (stat.size > MAX_SINGLE_PUT) {
      throw new Error(
        `${filePath} is ${stat.size} bytes, above the ${MAX_SINGLE_PUT} byte single-upload limit. Multipart upload is not built yet.`,
      );
    }
    const sha256 = await sha256File(filePath);
    const ns = namespace ? cleanNamespace(namespace) : namespaceDefault;
    const key = makeKey({ namespace: ns, sha256, filename: name || filePath });
    return {
      file: filePath,
      key,
      url: url(key),
      size: stat.size,
      sha256,
      contentType: contentTypeFor(name || filePath),
    };
  }

  // Store a file. Returns { key, url, size, sha256, contentType, status }
  // status: 'stored' (uploaded now), 'reused' (same bytes already there), 'dry-run'.
  async function put(filePath, { namespace, name, dryRun = false } = {}) {
    const p = await plan(filePath, { namespace, name });
    if (dryRun) return { ...p, status: 'dry-run' };

    const existing = await head(p.key);
    if (existing) return reuseOrConflict(p, existing);

    const res = await send('PUT', p.key, {
      headers: {
        'content-type': p.contentType,
        'content-length': String(p.size),
        'cache-control': CACHE_CONTROL,
        'if-none-match': '*',
        'x-amz-meta-sha256': p.sha256,
      },
      body: fs.createReadStream(filePath),
      payloadHash: p.sha256,
    });

    if (res.status === 200) return { ...p, status: 'stored' };
    if (res.status === 412) {
      // Another writer stored this key between our HEAD and our PUT.
      const now = await head(p.key);
      if (now) return reuseOrConflict(p, now);
    }
    throw errorFrom(res);
  }

  function reuseOrConflict(p, remote) {
    const sameSize = remote.size === p.size;
    const sameHash = remote.sha256 ? remote.sha256 === p.sha256 : true;
    if (sameSize && sameHash) return { ...p, status: 'reused' };
    throw new KeyConflictError(p.key, remote, p);
  }

  async function list({ prefix, limit = Infinity } = {}) {
    const out = [];
    let token;
    do {
      const res = await send('GET', null, {
        query: {
          'list-type': '2',
          prefix: prefix ?? `${namespaceDefault}/`,
          'max-keys': String(Math.min(1000, limit - out.length)),
          'continuation-token': token,
        },
      });
      if (res.status !== 200) throw errorFrom(res);
      const xml = res.body.toString('utf8');
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = xmlTag(m[1], 'Key');
        out.push({
          key,
          size: Number(xmlTag(m[1], 'Size')),
          lastModified: xmlTag(m[1], 'LastModified'),
          url: url(key),
        });
        if (out.length >= limit) break;
      }
      token = xmlTag(xml, 'IsTruncated') === 'true' ? xmlTag(xml, 'NextContinuationToken') : undefined;
    } while (token && out.length < limit);
    return out;
  }

  // Check that a key (or a public link) still holds what it should.
  async function verify(target, { file, checkPublic = false } = {}) {
    const key = keyFromUrl(target) ?? target;
    const checks = [];
    const add = (name, ok, detail) => checks.push({ name, ok, detail });

    if (/^https?:\/\//.test(String(target)) && keyFromUrl(target) === null) {
      add('link-origin', false, `not under R2_PUBLIC_URL (${config.publicUrl})`);
      return { key: null, url: String(target), ok: false, checks };
    }

    const remote = await head(key);
    add('exists', !!remote, remote ? `${remote.size} bytes, ${remote.contentType}` : 'no object at this key');
    if (!remote) return { key, url: url(key), ok: false, checks };

    const parsed = parseKey(key);
    if (parsed && remote.sha256) {
      add('hash-in-key', remote.sha256.startsWith(parsed.hash), `key ${parsed.hash}, stored sha256 ${remote.sha256.slice(0, 16)}`);
    } else {
      add('hash-in-key', true, 'skipped: object not written by r2-media (no sha256 metadata or key without hash)');
    }

    if (file) {
      const stat = fs.statSync(file);
      const local = await sha256File(file);
      const expected = remote.sha256 || (parsed ? parsed.hash : null);
      const hashOk = expected ? local.startsWith(expected) : true;
      add('local-file', stat.size === remote.size && hashOk, `local ${stat.size} bytes sha256 ${local.slice(0, 16)}`);
    }

    if (checkPublic) {
      try {
        const res = await transport({ method: 'GET', url: url(key), headers: { range: 'bytes=0-0' } });
        add('public-link', res.status === 200 || res.status === 206, `HTTP ${res.status} from ${url(key)}`);
      } catch (err) {
        add('public-link', false, err.message);
      }
    }

    return { key, url: url(key), ok: checks.every((c) => c.ok), checks };
  }

  async function remove(key) {
    const existed = await head(key);
    const res = await send('DELETE', key);
    if (res.status !== 204 && res.status !== 200) throw errorFrom(res);
    return { key, existed: !!existed };
  }

  return { put, plan, url, keyFromUrl, head, headBucket, list, verify, remove, namespace: namespaceDefault };
}
