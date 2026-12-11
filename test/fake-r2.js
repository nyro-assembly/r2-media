// A small S3-compatible server on 127.0.0.1 that behaves like R2 for the
// calls r2-media makes. It checks every SigV4 signature with the test
// secret and checks the body hash of every PUT, as R2 does.
// Unsigned GET /public/<key> stands for the bucket's public URL.

import http from 'node:http';
import { signRequest, parseAuthorization, parseAmzDate, sha256Hex } from '../src/sigv4.js';

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function decodePath(p) {
  return p.split('/').map(decodeURIComponent).join('/');
}

export async function startFakeR2({ accessKeyId, secretAccessKey, bucket, pageSize = 1000 }) {
  const state = {
    objects: new Map(), // key -> { body, contentType, sha256, cacheControl }
    log: [],
    publicEnabled: true,
    beforePut: null, // (key) => void, runs before the If-None-Match check
  };

  function reply(res, status, xmlBody, headers = {}) {
    res.writeHead(status, { 'content-type': 'application/xml', ...headers });
    res.end(xmlBody || '');
  }

  function error(res, status, code, message) {
    reply(res, status, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${xmlEscape(message)}</Message></Error>`);
  }

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const u = new URL(req.url, `http://${req.headers.host}`);
    state.log.push({ method: req.method, path: u.pathname, search: u.search, headers: { ...req.headers } });

    if (u.pathname.startsWith('/public/')) {
      if (!state.publicEnabled) return error(res, 401, 'Unauthorized', 'public access disabled');
      const obj = state.objects.get(decodePath(u.pathname.slice('/public/'.length)));
      if (!obj) return error(res, 404, 'NoSuchKey', 'not found');
      if (req.headers.range === 'bytes=0-0') {
        res.writeHead(206, { 'content-type': obj.contentType, 'content-range': `bytes 0-0/${obj.body.length}` });
        return res.end(obj.body.subarray(0, 1));
      }
      res.writeHead(200, { 'content-type': obj.contentType });
      return res.end(obj.body);
    }

    const auth = parseAuthorization(req.headers.authorization);
    if (!auth || auth.accessKeyId !== accessKeyId) return error(res, 403, 'InvalidAccessKeyId', 'unknown access key');
    for (const required of ['host', 'x-amz-date', 'x-amz-content-sha256']) {
      if (!auth.signedHeaders.includes(required)) return error(res, 403, 'AccessDenied', `${required} not signed`);
    }
    const signedHeaders = {};
    for (const n of auth.signedHeaders) signedHeaders[n] = req.headers[n];
    const expected = signRequest({
      method: req.method,
      url: `http://${req.headers.host}${req.url}`,
      headers: signedHeaders,
      payloadHash: req.headers['x-amz-content-sha256'],
      accessKeyId,
      secretAccessKey,
      region: auth.region,
      service: auth.service,
      date: parseAmzDate(req.headers['x-amz-date']),
    });
    if (expected.signature !== auth.signature) {
      return error(res, 403, 'SignatureDoesNotMatch', 'The request signature we calculated does not match the signature you provided.');
    }

    const parts = u.pathname.slice(1).split('/');
    const bucketName = decodeURIComponent(parts.shift());
    if (bucketName !== bucket) return error(res, 404, 'NoSuchBucket', 'The specified bucket does not exist.');
    const key = parts.length ? decodePath(parts.join('/')) : null;

    if (key === null) {
      if (req.method === 'HEAD') return reply(res, 200);
      if (req.method === 'GET' && u.searchParams.get('list-type') === '2') {
        const prefix = u.searchParams.get('prefix') || '';
        const max = Math.min(Number(u.searchParams.get('max-keys') || 1000), pageSize);
        const after = u.searchParams.get('continuation-token');
        const start = after ? Buffer.from(after, 'base64url').toString('utf8') : null;
        const keys = [...state.objects.keys()].filter((k) => k.startsWith(prefix) && (start === null || k > start)).sort();
        const page = keys.slice(0, max);
        const truncated = keys.length > max;
        const contents = page
          .map((k) => `<Contents><Key>${xmlEscape(k)}</Key><LastModified>2026-12-10T00:00:00.000Z</LastModified><Size>${state.objects.get(k).body.length}</Size></Contents>`)
          .join('');
        const token = truncated ? `<NextContinuationToken>${Buffer.from(page.at(-1)).toString('base64url')}</NextContinuationToken>` : '';
        return reply(res, 200, `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name>${contents}<IsTruncated>${truncated}</IsTruncated>${token}</ListBucketResult>`);
      }
      return error(res, 400, 'InvalidRequest', 'unsupported bucket call');
    }

    if (req.method === 'HEAD') {
      const obj = state.objects.get(key);
      if (!obj) {
        res.writeHead(404);
        return res.end();
      }
      const headers = { 'content-length': obj.body.length, 'content-type': obj.contentType, etag: `"${sha256Hex(obj.body).slice(0, 32)}"`, 'last-modified': 'Thu, 10 Dec 2026 00:00:00 GMT' };
      if (obj.sha256) headers['x-amz-meta-sha256'] = obj.sha256;
      res.writeHead(200, headers);
      return res.end();
    }

    if (req.method === 'PUT') {
      if (sha256Hex(body) !== req.headers['x-amz-content-sha256']) {
        return error(res, 400, 'XAmzContentSHA256Mismatch', 'The provided x-amz-content-sha256 header does not match what was computed.');
      }
      if (state.beforePut) state.beforePut(key);
      if (req.headers['if-none-match'] === '*' && state.objects.has(key)) {
        return error(res, 412, 'PreconditionFailed', 'At least one of the pre-conditions you specified did not hold');
      }
      if (req.headers['if-match']) {
        const current = state.objects.get(key);
        if (!current || `"${sha256Hex(current.body).slice(0, 32)}"` !== req.headers['if-match']) {
          return error(res, 412, 'PreconditionFailed', 'At least one of the pre-conditions you specified did not hold');
        }
      }
      state.objects.set(key, {
        body,
        contentType: req.headers['content-type'],
        sha256: req.headers['x-amz-meta-sha256'] || null,
        cacheControl: req.headers['cache-control'],
      });
      return reply(res, 200, '', { etag: `"${sha256Hex(body).slice(0, 32)}"` });
    }

    if (req.method === 'DELETE') {
      state.objects.delete(key);
      res.writeHead(204);
      return res.end();
    }

    return error(res, 400, 'InvalidRequest', 'unsupported object call');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    ...state,
    state,
    endpoint: `http://127.0.0.1:${port}`,
    publicUrl: `http://127.0.0.1:${port}/public`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
