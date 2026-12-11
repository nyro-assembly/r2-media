// Configuration from environment variables and one optional env file.
// No secret lives in code. Environment variables win over the file.
//
// File lookup, first match wins:
//   $R2_MEDIA_ENV_FILE
//   ~/.config/r2-media/r2.env
//   ~/.config/gbravo/r2.env        (the file gmtermux #141 already uses on eury)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Each field: accepted names, first found wins. The second names are the
// ones gmtermux #141 wrote, kept so its existing file works unchanged.
export const FIELDS = {
  accountId: ['R2_ACCOUNT_ID'],
  endpoint: ['R2_ENDPOINT'],
  accessKeyId: ['R2_ACCESS_KEY_ID', 'R2_ACCESS_KEY'],
  secretAccessKey: ['R2_SECRET_ACCESS_KEY', 'R2_SECRET_KEY'],
  bucket: ['R2_BUCKET'],
  publicUrl: ['R2_PUBLIC_URL'],
  namespace: ['R2_MEDIA_NAMESPACE'],
};

const SECRET_FIELDS = new Set(['accessKeyId', 'secretAccessKey']);

export class ConfigError extends Error {
  constructor(message, missing = []) {
    super(message);
    this.name = 'ConfigError';
    this.missing = missing;
  }
}

export function parseEnvFile(text) {
  const vars = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (value.length >= 2 && value[0] === value.at(-1) && (value[0] === '"' || value[0] === "'")) {
      value = value.slice(1, -1);
    }
    vars[m[1]] = value;
  }
  return vars;
}

// HOME comes from the env passed in, so a caller (or a test) that passes
// its own env never reads the real ~/.config by accident.
function homeOf(env) {
  return env.HOME || os.homedir();
}

export function findEnvFile({ env = process.env, home = homeOf(env) } = {}) {
  if (env.R2_MEDIA_ENV_FILE) {
    return fs.existsSync(env.R2_MEDIA_ENV_FILE) ? env.R2_MEDIA_ENV_FILE : null;
  }
  const candidates = [
    path.join(home, '.config', 'r2-media', 'r2.env'),
    path.join(home, '.config', 'gbravo', 'r2.env'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function isLoopback(u) {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
}

function checkUrl(name, value) {
  let u;
  try {
    u = new URL(value);
  } catch {
    return `${name} is not a URL`;
  }
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && isLoopback(u)) return null; // local test server only
  return `${name} must start with https://`;
}

/**
 * Returns { config, sources, file, warnings }.
 * Throws ConfigError naming the missing variables (never their values).
 */
export function loadConfig({ env = process.env, home = homeOf(env), requireCredentials = true } = {}) {
  const file = findEnvFile({ env, home });
  const fromFile = file ? parseEnvFile(fs.readFileSync(file, 'utf8')) : {};
  const warnings = [];

  if (file) {
    try {
      const mode = fs.statSync(file).mode & 0o777;
      if (mode & 0o077) {
        warnings.push(
          `${file} can be read by other users (mode ${mode.toString(8)}). Run: chmod 600 ${file}`,
        );
      }
    } catch {
      /* stat failure is reported by the read above */
    }
  }

  const config = {};
  const sources = {};
  for (const [field, names] of Object.entries(FIELDS)) {
    for (const name of names) {
      if (env[name]) {
        config[field] = env[name];
        sources[field] = `env ${name}`;
        break;
      }
    }
    if (config[field]) continue;
    for (const name of names) {
      if (fromFile[name]) {
        config[field] = fromFile[name];
        sources[field] = `file ${name}`;
        break;
      }
    }
  }

  if (!config.endpoint && config.accountId) {
    config.endpoint = `https://${config.accountId}.r2.cloudflarestorage.com`;
    sources.endpoint = `${sources.accountId} (derived)`;
  }

  const required = ['endpoint', 'bucket', 'publicUrl'];
  if (requireCredentials) required.push('accessKeyId', 'secretAccessKey');
  const missing = required.filter((f) => !config[f]);
  if (missing.length) {
    const names = missing.map((f) =>
      f === 'endpoint' ? 'R2_ACCOUNT_ID (or R2_ENDPOINT)' : FIELDS[f][0],
    );
    throw new ConfigError(
      `R2 configuration incomplete. Missing: ${names.join(', ')}. ` +
        `Looked in the environment and in ${file || 'no env file (none found)'}.`,
      names,
    );
  }

  for (const [field, name] of [
    ['endpoint', 'R2_ENDPOINT'],
    ['publicUrl', 'R2_PUBLIC_URL'],
  ]) {
    const problem = checkUrl(name, config[field]);
    if (problem) throw new ConfigError(problem, [name]);
  }
  config.endpoint = config.endpoint.replace(/\/+$/, '');
  config.publicUrl = config.publicUrl.replace(/\/+$/, '');

  return { config, sources, file, warnings };
}

// Shown by `r2-media doctor`. Never prints a credential. The account id
// inside the endpoint is shortened: it is an identifier, not a secret, but
// it has no reason to appear in a log.
export function describeConfig({ config, sources, file, warnings }) {
  const lines = [`env file: ${file || '(none)'}`];
  for (const field of Object.keys(FIELDS)) {
    if (field === 'accountId') continue;
    const value = config[field];
    let shown;
    if (!value) shown = '(not set)';
    else if (SECRET_FIELDS.has(field)) shown = 'set (hidden)';
    else if (field === 'endpoint') shown = maskEndpoint(value);
    else shown = value;
    const src = sources[field] ? `  [${sources[field]}]` : '';
    lines.push(`${field.padEnd(16)} ${shown}${src}`);
  }
  for (const w of warnings) lines.push(`warning: ${w}`);
  return lines.join('\n');
}

export function maskEndpoint(endpoint) {
  return endpoint.replace(/^(https?:\/\/)([0-9a-f]{4})[0-9a-f]{8,}(\.)/i, '$1$2…$3');
}
