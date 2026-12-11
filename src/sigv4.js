// AWS Signature Version 4, the signing scheme R2's S3-compatible API accepts.
// Pure functions: no clock, no network. The caller passes the date.

import { createHash, createHmac } from 'node:crypto';

export const EMPTY_SHA256 =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

// RFC 3986 encoding as SigV4 requires: A-Z a-z 0-9 - _ . ~ stay, the rest is %XX.
export function uriEncode(value) {
  return encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

// Encode an object key for a URL path: each segment encoded, slashes kept.
export function encodeKeyPath(key) {
  return String(key).split('/').map(uriEncode).join('/');
}

export function buildQuery(params) {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

// 2015-08-30T12:36:00.000Z -> 20150830T123600Z
export function amzDate(date) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

export function parseAmzDate(value) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value || '');
  if (!m) return null;
  return new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
}

function canonicalQuery(searchParams) {
  const pairs = [];
  for (const [k, v] of searchParams) pairs.push([uriEncode(k), uriEncode(v)]);
  pairs.sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0));
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

/**
 * Sign one request. Every header passed in is signed.
 * `url` must already carry an encoded path (see encodeKeyPath) and a query
 * built with buildQuery. S3 paths are not normalized and not double-encoded.
 * Returns the headers to send, including authorization and x-amz-date.
 */
export function signRequest({
  method,
  url,
  headers = {},
  payloadHash,
  accessKeyId,
  secretAccessKey,
  region = 'auto',
  service = 's3',
  date,
}) {
  const u = new URL(url);
  const stamp = amzDate(date);
  const day = stamp.slice(0, 8);

  const h = {};
  for (const [k, v] of Object.entries(headers)) {
    h[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
  }
  if (!h.host) h.host = u.host;
  h['x-amz-date'] = stamp;

  const names = Object.keys(h).sort();
  const canonicalHeaders = names.map((n) => `${n}:${h[n]}\n`).join('');
  const signedHeaders = names.join(';');

  const canonicalRequest = [
    method.toUpperCase(),
    u.pathname || '/',
    canonicalQuery(u.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${day}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    stamp,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmac('AWS4' + secretAccessKey, day);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    headers: { ...h, authorization },
    signature,
    signedHeaders,
    canonicalRequest,
    stringToSign,
  };
}

// Parse an Authorization header produced by signRequest (used by the test server).
export function parseAuthorization(value) {
  const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(
    value || '',
  );
  if (!m) return null;
  return {
    accessKeyId: m[1],
    day: m[2],
    region: m[3],
    service: m[4],
    signedHeaders: m[5].split(';'),
    signature: m[6],
  };
}
