// Object keys: <namespace>/<first 16 hex of sha256>/<safe file name>
//
// The key carries the content hash, so one key never points at two
// different files. Uploading the same bytes twice gives the same key and
// the same link. A link written into a repo keeps meaning the bytes it
// meant on the day it was written.

import fs from 'node:fs';
import path from 'node:path';

export const HASH_CHARS = 16;

function clean(segment) {
  return String(segment)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
}

// "Écoute A — prise 2.M4A" -> "ecoute-a-prise-2.m4a"
export function safeName(filename) {
  const base = path.basename(String(filename));
  const rawExt = path.extname(base);
  const stem = base.slice(0, base.length - rawExt.length);
  const ext = rawExt.toLowerCase().replace(/[^a-z0-9.]/g, '').replace(/^\.$/, '');
  const cleanStem = clean(stem).slice(0, 80).replace(/[-.]+$/, '') || 'file';
  return cleanStem + ext;
}

// "Sugi/Muse Space" -> "sugi/muse-space". Empty segments are dropped.
export function cleanNamespace(namespace) {
  const parts = String(namespace || '')
    .split('/')
    .map(clean)
    .filter(Boolean);
  if (parts.length === 0) throw new Error('namespace is empty after cleaning');
  return parts.join('/');
}

export function makeKey({ namespace, sha256, filename }) {
  if (!/^[0-9a-f]{64}$/.test(sha256 || '')) throw new Error('sha256 must be 64 hex characters');
  return `${cleanNamespace(namespace)}/${sha256.slice(0, HASH_CHARS)}/${safeName(filename)}`;
}

export function parseKey(key) {
  const m = new RegExp(`^(.+)/([0-9a-f]{${HASH_CHARS}})/([^/]+)$`).exec(String(key));
  if (!m) return null;
  return { namespace: m[1], hash: m[2], name: m[3] };
}

// Namespace when none is given: the name of the git repository the
// command runs in, found by walking up to a .git entry. Outside a repo: "misc".
export function defaultNamespace(cwd = process.cwd()) {
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) {
      try {
        return cleanNamespace(path.basename(dir));
      } catch {
        return 'misc';
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return 'misc';
    dir = parent;
  }
}

const TYPES = {
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.aac': 'audio/aac',
  '.amr': 'audio/amr',
  '.mid': 'audio/midi',
  '.midi': 'audio/midi',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.abc': 'text/vnd.abc; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json',
  '.vtt': 'text/vtt; charset=utf-8',
  '.srt': 'application/x-subrip',
  // Web files: a browser renders these only when the type says so.
  // Stored as application/octet-stream, an .html page is downloaded instead.
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.ico': 'image/x-icon',
};

export function contentTypeFor(filename) {
  return TYPES[path.extname(String(filename)).toLowerCase()] || 'application/octet-stream';
}
