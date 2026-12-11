import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { signRequest, uriEncode, buildQuery, encodeKeyPath, amzDate, EMPTY_SHA256, sha256Hex } from '../src/sigv4.js';

// Reference values published by AWS in its SigV4 documentation and test suite.

test('AWS SigV4 test suite: get-vanilla', () => {
  const s = signRequest({
    method: 'GET',
    url: 'https://example.amazonaws.com/',
    headers: {},
    payloadHash: EMPTY_SHA256,
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1',
    service: 'service',
    date: new Date('2015-08-30T12:36:00Z'),
  });
  assert.equal(s.signature, '5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
});

const S3_EXAMPLE = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  region: 'us-east-1',
  service: 's3',
  date: new Date('2013-05-24T00:00:00Z'),
};

test('AWS S3 SigV4 example: GET object with range', () => {
  const s = signRequest({
    ...S3_EXAMPLE,
    method: 'GET',
    url: 'https://examplebucket.s3.amazonaws.com/test.txt',
    headers: { range: 'bytes=0-9', 'x-amz-content-sha256': EMPTY_SHA256 },
    payloadHash: EMPTY_SHA256,
  });
  assert.equal(s.signature, 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
});

test('AWS S3 SigV4 example: PUT object with an encoded key', () => {
  const payload = sha256Hex('Welcome to Amazon S3.');
  const s = signRequest({
    ...S3_EXAMPLE,
    method: 'PUT',
    url: `https://examplebucket.s3.amazonaws.com/${encodeKeyPath('test$file.text')}`,
    headers: {
      date: 'Fri, 24 May 2013 00:00:00 GMT',
      'x-amz-storage-class': 'REDUCED_REDUNDANCY',
      'x-amz-content-sha256': payload,
    },
    payloadHash: payload,
  });
  assert.equal(s.signature, '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd');
});

test('AWS S3 SigV4 example: GET bucket list with a query', () => {
  const s = signRequest({
    ...S3_EXAMPLE,
    method: 'GET',
    url: `https://examplebucket.s3.amazonaws.com/?${buildQuery({ 'max-keys': '2', prefix: 'J' })}`,
    headers: { 'x-amz-content-sha256': EMPTY_SHA256 },
    payloadHash: EMPTY_SHA256,
  });
  assert.equal(s.signature, '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7');
});

test('uriEncode follows RFC 3986', () => {
  assert.equal(uriEncode("a b!'()*~-_."), 'a%20b%21%27%28%29%2A~-_.');
  assert.equal(uriEncode('é'), '%C3%A9');
  assert.equal(encodeKeyPath('sugi/ab12/prise 1.m4a'), 'sugi/ab12/prise%201.m4a');
});

test('buildQuery sorts and drops undefined values', () => {
  assert.equal(buildQuery({ prefix: 'a b/', 'list-type': '2', token: undefined }), 'list-type=2&prefix=a%20b%2F');
});

test('amzDate', () => {
  assert.equal(amzDate(new Date('2026-12-10T23:45:01.123Z')), '20261210T234501Z');
});

// Cross-check against botocore, the signer behind the aws CLI, on the
// exact requests r2-media sends to R2. Skipped when botocore is absent.

function botocore(requests) {
  const script = fileURLToPath(new URL('./botocore-sign.py', import.meta.url));
  return new Promise((resolve) => {
    const child = execFile('python3', ['-I', script], (err, stdout) => {
      if (err) return resolve(null);
      try {
        resolve(JSON.parse(stdout));
      } catch {
        resolve(null);
      }
    });
    child.stdin.end(JSON.stringify(requests));
  });
}

test('signatures match botocore for R2 requests', async (t) => {
  const creds = { accessKeyId: 'R2TESTACCESSKEYEXAMPLE', secretAccessKey: 'r2/test+secret/EXAMPLE/0000000000000000000' };
  const date = new Date('2026-12-10T23:59:59Z');
  const endpoint = 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com';
  const body = 'fake audio bytes';
  const cases = [
    {
      method: 'PUT',
      url: `${endpoint}/gmusic-media/${encodeKeyPath("sugi/muse space/0123456789abcdef/écoute (prise 2)'s.m4a")}`,
      headers: {
        'content-type': 'audio/mp4',
        'content-length': String(Buffer.byteLength(body)),
        'cache-control': 'public, max-age=31536000, immutable',
        'if-none-match': '*',
        'x-amz-meta-sha256': sha256Hex(body),
        'x-amz-content-sha256': sha256Hex(body),
      },
      payloadHash: sha256Hex(body),
    },
    {
      method: 'HEAD',
      url: `${endpoint}/gmusic-media/sugi/0123456789abcdef/take.m4a`,
      headers: { 'x-amz-content-sha256': EMPTY_SHA256 },
      payloadHash: EMPTY_SHA256,
    },
    {
      method: 'GET',
      url: `${endpoint}/gmusic-media?${buildQuery({ 'list-type': '2', prefix: 'sugi/muse space/', 'max-keys': '1000', 'continuation-token': 'abc+/=' })}`,
      headers: { 'x-amz-content-sha256': EMPTY_SHA256 },
      payloadHash: EMPTY_SHA256,
    },
  ];
  const ours = cases.map((c) => signRequest({ ...c, ...creds, date }));
  const reference = await botocore(
    cases.map((c, i) => {
      const headers = { ...ours[i].headers };
      delete headers.authorization;
      return { method: c.method, url: c.url, headers, timestamp: amzDate(date), region: 'auto', ...creds };
    }),
  );
  if (!reference) {
    t.skip('python3 with botocore not available');
    return;
  }
  for (let i = 0; i < cases.length; i++) {
    assert.equal(ours[i].canonicalRequest, reference[i].canonical, `canonical request differs for ${cases[i].method}`);
    assert.equal(ours[i].signature, reference[i].signature, `signature differs for ${cases[i].method}`);
  }
});
