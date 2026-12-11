// r2-media command line. stdout carries the result (links, JSON);
// stderr carries status lines, so `URL=$(r2-media put f.m4a)` works.

import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, describeConfig, ConfigError } from './config.js';
import { createMediaStore, KeyConflictError } from './store.js';

const HELP = `r2-media: store a media file in Cloudflare R2, keep only its link.

  r2-media put <file>... [--namespace NS] [--name NAME] [--dry-run] [--json] [--record]
  r2-media url <key>
  r2-media list [PREFIX] [--limit N] [--json]
  r2-media verify <key|link>... [--file PATH] [--public] [--json]
  r2-media verify --all [--public] [--json]       checks every line of the record file
  r2-media rm <key> --yes
  r2-media doctor [--online]

  --record            append each stored link to the record file (default ./r2-media.jsonl)
  --record-file PATH  use another record file
  --dry-run           compute key and link, send nothing (no credentials needed)

Configuration: environment variables or an env file, see README.md.
Exit codes: 0 done, 1 an operation failed, 2 usage or configuration error.`;

const BOOL = new Set(['dry-run', 'json', 'record', 'public', 'yes', 'online', 'all', 'help']);

export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') {
      flags.help = true;
    } else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (eq > 0) flags[name] = a.slice(eq + 1);
      else if (BOOL.has(name)) flags[name] = true;
      else if (i + 1 < argv.length) flags[name] = argv[++i];
      else throw new UsageError(`--${name} needs a value`);
    } else {
      positional.push(a);
    }
  }
  return { command: positional.shift(), positional, flags };
}

class UsageError extends Error {}

function human(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function readRecord(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l, i) => {
      try {
        return JSON.parse(l);
      } catch {
        throw new UsageError(`${file} line ${i + 1} is not JSON`);
      }
    });
}

function appendRecord(file, entries) {
  const known = new Set(readRecord(file).map((e) => e.key));
  const fresh = entries.filter((e) => !known.has(e.key));
  if (fresh.length) fs.appendFileSync(file, fresh.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return fresh.length;
}

export async function main(argv, { env = process.env, stdout = process.stdout, stderr = process.stderr, transport, cwd = process.cwd() } = {}) {
  const out = (s) => stdout.write(s + '\n');
  const err = (s) => stderr.write(s + '\n');

  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    err(e.message);
    return 2;
  }
  const { command, positional, flags } = args;
  if (!command || flags.help || command === 'help') {
    out(HELP);
    return command || flags.help ? 0 : 2;
  }

  const recordFile = path.resolve(cwd, flags['record-file'] || 'r2-media.jsonl');
  const needsCredentials = !(command === 'url' || (command === 'put' && flags['dry-run']));

  let loaded;
  try {
    loaded = loadConfig({ env, requireCredentials: needsCredentials });
  } catch (e) {
    if (e instanceof ConfigError) {
      err(e.message);
      err('See README.md, section "Configurer".');
      return 2;
    }
    throw e;
  }
  for (const w of loaded.warnings) err(`warning: ${w}`);

  const store = createMediaStore({ config: loaded.config, transport, cwd });

  try {
    switch (command) {
      case 'put': {
        if (!positional.length) throw new UsageError('put needs at least one file');
        if (flags.name && positional.length > 1) throw new UsageError('--name works with one file only');
        const results = [];
        for (const file of positional) {
          const r = await store.put(path.resolve(cwd, file), {
            namespace: flags.namespace,
            name: flags.name,
            dryRun: !!flags['dry-run'],
          });
          results.push({ ...r, file });
          err(`${r.status.padEnd(7)} ${r.key}  ${human(r.size)}`);
          if (!flags.json) out(r.url);
        }
        if (flags.json) out(JSON.stringify(results, null, 2));
        if (flags.record && !flags['dry-run']) {
          const at = new Date().toISOString();
          const n = appendRecord(
            recordFile,
            results.map((r) => ({
              key: r.key,
              url: r.url,
              size: r.size,
              sha256: r.sha256,
              contentType: r.contentType,
              source: path.relative(cwd, path.resolve(cwd, r.file)),
              at,
            })),
          );
          err(`recorded ${n} new link(s) in ${path.relative(cwd, recordFile) || recordFile}`);
        }
        return 0;
      }

      case 'url': {
        if (positional.length !== 1) throw new UsageError('url needs one key');
        out(store.url(positional[0]));
        return 0;
      }

      case 'list': {
        const limit = flags.limit ? Number(flags.limit) : Infinity;
        if (flags.limit && !(limit > 0)) throw new UsageError('--limit must be a positive number');
        const items = await store.list({ prefix: positional[0], limit });
        if (flags.json) out(JSON.stringify(items, null, 2));
        else for (const it of items) out(`${it.key}\t${human(it.size)}\t${it.lastModified}`);
        err(`${items.length} object(s)`);
        return 0;
      }

      case 'verify': {
        let targets = positional;
        if (flags.all) {
          targets = readRecord(recordFile).map((e) => e.key);
          if (!targets.length) throw new UsageError(`no entries in ${recordFile}`);
        }
        if (!targets.length) throw new UsageError('verify needs a key, a link, or --all');
        if (flags.file && targets.length > 1) throw new UsageError('--file works with one target only');
        const reports = [];
        for (const t of targets) {
          const r = await store.verify(t, {
            file: flags.file ? path.resolve(cwd, flags.file) : undefined,
            checkPublic: !!flags.public,
          });
          reports.push(r);
          if (!flags.json) {
            out(`${r.ok ? 'ok  ' : 'FAIL'}  ${r.url}`);
            for (const c of r.checks) out(`      ${c.ok ? '✓' : '✗'} ${c.name}: ${c.detail}`);
          }
        }
        if (flags.json) out(JSON.stringify(reports, null, 2));
        return reports.every((r) => r.ok) ? 0 : 1;
      }

      case 'rm': {
        if (positional.length !== 1) throw new UsageError('rm needs one key');
        if (!flags.yes) {
          err(`rm would delete ${positional[0]} and break every link to it. Add --yes to do it.`);
          return 2;
        }
        const r = await store.remove(positional[0]);
        err(r.existed ? `deleted ${r.key}` : `nothing at ${r.key}`);
        return 0;
      }

      case 'doctor': {
        out(describeConfig(loaded));
        out(`namespace used   ${store.namespace}  [R2_MEDIA_NAMESPACE, else this folder's git repository name]`);
        if (flags.online) {
          await store.headBucket();
          out(`bucket reachable with these credentials (HEAD, read only)`);
        } else {
          out('no network call made (add --online to check the bucket, read only)');
        }
        return 0;
      }

      default:
        throw new UsageError(`unknown command "${command}". Run: r2-media help`);
    }
  } catch (e) {
    if (e instanceof UsageError) {
      err(e.message);
      return 2;
    }
    if (e instanceof KeyConflictError) {
      err(e.message);
      return 1;
    }
    err(`error: ${e.message}`);
    return 1;
  }
}
