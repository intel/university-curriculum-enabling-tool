#!/usr/bin/env node

// Copyright (C) 2025 Intel Corporation
// SPDX-License-Identifier: Apache-2.0

// Contamination controls for distribution packages (threat T8). Uses Node built-ins only.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const MANIFEST_NAME = 'MANIFEST.sha256';

const MIN_SECRET_LENGTH = 8;
const MAX_LITERAL_SCAN_BYTES = 64 * 1024 * 1024;
const MAX_PATTERN_SCAN_BYTES = 5 * 1024 * 1024;

const FORBIDDEN_DIR_NAMES = new Set([
  '__pycache__', '.pytest_cache', 'evidence', '.git', '.github', '.vscode',
  'venv', '.venv', '.process-manager', '.dist-clean-db',
]);
const ENV_TEMPLATE_NAMES = new Set(['.env.template', '.env.example', '.env.sample']);
const BACKEND_FORBIDDEN =
  /(^|\/)backend\/(images(\/|$)|tests(\/|$)|upload_security\/(test_[^/]*\.py|conftest\.py|pytest\.ini|requirements-test\.txt)$)/;
// Test and spec sources (e.g. redact.test.ts) must not ship. Anything under node_modules or thirdparty returns
// earlier in classifyForbidden, so vendored test files are never flagged.
const TEST_SOURCE_FILE = /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/;
const BINARY_EXTENSIONS =
  /\.(png|jpe?g|gif|webp|ico|bmp|avif|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|br|node|so|dll|exe|dylib|wasm|mp[34]|wav|onnx|bin|db|traineddata)$/i;

// Matches HF_TOKEN, PAYLOAD_SECRET, *_PASSWORD, *_API_KEY; not RAG_TOKEN_MAX or *_SIZE_TOKEN.
export const SECRET_KEY_REGEX =
  /(^|_)(SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|SECRET_?KEY|CREDENTIALS?)($|_)|(^|_)(HF|AUTH|ACCESS|API|BEARER|GITHUB|GH)_TOKEN$|^TOKEN$/i;

// Private-key pattern requires a base64 body so PEM header strings in bundled libraries do not match.
const SECRET_PATTERNS = [
  ['private-key-block', /-----BEGIN [A-Z ]*PRIVATE KEY-----\s*[A-Za-z0-9+/=]{64,}/],
  ['aws-access-key-id', /\bAKIA[0-9A-Z]{16}\b/],
  ['github-token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['huggingface-token', /\bhf_[A-Za-z0-9]{34,}\b/],
];

const toPosix = (p) => p.split(path.sep).join('/');

export function parseEnvContent(text) {
  const entries = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2];
    const quote = value[0];
    if (quote === '"' || quote === "'") {
      const end = value.indexOf(quote, 1);
      value = end === -1 ? value.slice(1) : value.slice(1, end);
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }
    entries.push({ key: match[1], value });
  }
  return entries;
}

export function findSecretAssignments(envFile) {
  const text = fs.readFileSync(envFile, 'utf8');
  return parseEnvContent(text)
    .filter(({ key, value }) => SECRET_KEY_REGEX.test(key) && value.trim() !== '')
    .map(({ key }) => key);
}

export function defaultEnvFiles(rootDir) {
  return [
    path.join(rootDir, '.env'),
    path.join(rootDir, 'frontend', '.env'),
    path.join(rootDir, 'backend', '.env'),
  ];
}

// Secret values from the build host that must never appear in a package.
export function collectKnownSecrets(envFiles = [], environment = process.env) {
  const secrets = new Set();
  const add = (key, value) => {
    if (SECRET_KEY_REGEX.test(key) && typeof value === 'string' && value.length >= MIN_SECRET_LENGTH) {
      secrets.add(value);
    }
  };
  for (const file of envFiles) {
    if (!fs.existsSync(file)) continue;
    for (const { key, value } of parseEnvContent(fs.readFileSync(file, 'utf8'))) add(key, value);
  }
  for (const [key, value] of Object.entries(environment)) add(key, value);
  return [...secrets];
}

// Returns a reason string when a dist-relative path must not ship, otherwise null.
export function classifyForbidden(distRelPath) {
  const rel = toPosix(distRelPath).replace(/^\.\//, '');
  const segments = rel.split('/').filter(Boolean);
  if (segments.length === 0) return null;
  const base = segments[segments.length - 1];

  if (/^\.env(\..*)?$/.test(base) && !ENV_TEMPLATE_NAMES.has(base)) return 'env-file';
  if (/^id_(rsa|dsa|ecdsa|ed25519)$/.test(base)) return 'private-key';

  if (segments.includes('node_modules') || segments.includes('thirdparty')) return null;

  for (const segment of segments) {
    if (FORBIDDEN_DIR_NAMES.has(segment)) return `forbidden-directory:${segment}`;
  }
  if (/\.(pem|key|p12|pfx|jks|keystore)$/i.test(base)) return 'key-material';
  if (/^\.(npmrc|netrc|pypirc)$/.test(base)) return 'credentials-file';
  if (/\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$/i.test(base)) return 'database';
  if (/\.(log|pyc|pyo)$/i.test(base)) return 'generated-artifact';
  if (BACKEND_FORBIDDEN.test(rel) || TEST_SOURCE_FILE.test(base)) return 'test-or-runtime-data';
  return null;
}

// Builds an fs-extra copy filter; distPrefix is the destination path relative to the package root.
export function createDistCopyFilter(sourceRoot, distPrefix, log = console.log) {
  const root = path.resolve(sourceRoot);
  return (src) => {
    const rel = toPosix(path.relative(root, path.resolve(src)));
    const distRel = rel ? `${distPrefix}/${rel}` : distPrefix;
    const reason = classifyForbidden(distRel);
    if (reason) {
      log(`[dist-filter] excluded ${distRel} (${reason})`);
      return false;
    }
    return true;
  };
}

export function walkDistFiles(distDir) {
  const root = path.resolve(distDir);
  const items = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = toPosix(path.relative(root, abs));
      if (entry.isSymbolicLink()) items.push({ rel, abs, type: 'symlink' });
      else if (entry.isDirectory()) {
        items.push({ rel, abs, type: 'dir' });
        stack.push(abs);
      } else if (entry.isFile()) items.push({ rel, abs, type: 'file' });
      else items.push({ rel, abs, type: 'other' });
    }
  }
  return items.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

export function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.alloc(1024 * 1024);
  try {
    let bytes;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytes));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function isUnder(rel, dirRel) {
  return rel === dirRel || rel.startsWith(`${dirRel}/`);
}

export function verifyDistDirectory(distDir, options = {}) {
  const allowedDatabaseSha256 = new Set(
    (options.allowedDatabaseSha256 || []).map((hash) => hash.toLowerCase())
  );
  const knownSecrets = (options.knownSecrets || []).filter((s) => s && s.length >= MIN_SECRET_LENGTH);
  const root = path.resolve(distDir);
  const realRoot = fs.realpathSync(root);
  const violations = [];
  const flaggedDirs = [];
  let filesScanned = 0;

  for (const item of walkDistFiles(root)) {
    if (item.rel === MANIFEST_NAME) continue;
    if (flaggedDirs.some((dir) => isUnder(item.rel, dir))) continue;

    const base = path.posix.basename(item.rel);
    const reason = classifyForbidden(item.rel);

    if (item.type === 'other') {
      violations.push({ path: item.rel, reason: 'special-file' });
      continue;
    }

    if (item.type === 'symlink') {
      let target;
      try {
        target = fs.realpathSync(item.abs);
      } catch {
        violations.push({ path: item.rel, reason: 'broken-symlink' });
        continue;
      }
      if (target !== realRoot && !target.startsWith(realRoot + path.sep)) {
        violations.push({ path: item.rel, reason: 'symlink-escapes-package' });
      } else if (reason) {
        violations.push({ path: item.rel, reason });
      }
      continue;
    }

    if (item.type === 'dir') {
      if (reason) {
        violations.push({ path: item.rel, reason });
        flaggedDirs.push(item.rel);
      }
      continue;
    }

    if (reason === 'env-file' || ENV_TEMPLATE_NAMES.has(base)) {
      const keys = findSecretAssignments(item.abs);
      if (keys.length > 0) {
        violations.push({ path: item.rel, reason: `env-file-contains-secret:${keys.join(',')}` });
      }
    } else if (reason === 'database') {
      if (!allowedDatabaseSha256.has(sha256File(item.abs))) {
        violations.push({ path: item.rel, reason: 'database-differs-from-clean-baseline' });
      }
    } else if (reason) {
      violations.push({ path: item.rel, reason });
    }

    const segments = item.rel.split('/');
    const isVendor = segments.includes('node_modules') || segments.includes('thirdparty');
    const size = fs.statSync(item.abs).size;
    filesScanned += 1;

    if (!segments.includes('thirdparty') && size <= MAX_LITERAL_SCAN_BYTES && knownSecrets.length > 0) {
      const content = fs.readFileSync(item.abs);
      for (const secret of knownSecrets) {
        if (content.includes(secret)) {
          violations.push({ path: item.rel, reason: 'contains-build-host-secret-value' });
          break;
        }
      }
    }

    if (!isVendor && size <= MAX_PATTERN_SCAN_BYTES && !BINARY_EXTENSIONS.test(base)) {
      const text = fs.readFileSync(item.abs).toString('latin1');
      for (const [name, pattern] of SECRET_PATTERNS) {
        if (pattern.test(text)) violations.push({ path: item.rel, reason: `secret-pattern:${name}` });
      }
    }
  }

  return { ok: violations.length === 0, violations, filesScanned };
}

// Writes `sha256sum -c` compatible manifest of every regular file; returns the sorted relative paths.
export function writeManifest(distDir) {
  const root = path.resolve(distDir);
  const items = walkDistFiles(root);
  const files = items.filter((item) => item.type === 'file' && item.rel !== MANIFEST_NAME);
  const lines = files.map((item) => `${sha256File(item.abs)}  ${item.rel}`);
  fs.writeFileSync(path.join(root, MANIFEST_NAME), `${lines.join('\n')}\n`);
  return {
    files: files.map((item) => item.rel),
    symlinks: items.filter((item) => item.type === 'symlink').map((item) => item.rel),
  };
}

// Every zip member must be a manifest file (or at/under a symlink) and every manifest file must be in the zip.
export function compareArchiveToManifest(zipFileNames, manifest, archiveRoot) {
  const prefix = `${archiveRoot}/`;
  const members = zipFileNames
    .map((name) => (name.startsWith(prefix) ? name.slice(prefix.length) : name))
    .filter((name) => name && !name.endsWith('/'));
  const expected = new Set([...manifest.files, MANIFEST_NAME]);
  const memberSet = new Set(members);
  const unexpected = members.filter(
    (name) => !expected.has(name) && !manifest.symlinks.some((link) => isUnder(name, link))
  );
  const missing = [...expected].filter((name) => !memberSet.has(name));
  return { ok: unexpected.length === 0 && missing.length === 0, unexpected, missing };
}

export function writeArchiveChecksum(zipFile) {
  const checksumFile = `${zipFile}.sha256`;
  const digest = sha256File(zipFile);
  fs.writeFileSync(checksumFile, `${digest}  ${path.basename(zipFile)}\n`);
  return { checksumFile, digest };
}

function runCli(argv) {
  const [command, target, ...rest] = argv;
  if (command !== 'verify' || !target) {
    console.error('Usage: node scripts/dist-verify.mjs verify <package-dir> [--allow-db-sha256 <hex>]... [--env-file <file>]...');
    return 2;
  }
  const allowedDatabaseSha256 = [];
  const envFiles = defaultEnvFiles(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
  for (let i = 0; i < rest.length; i += 2) {
    if (rest[i] === '--allow-db-sha256' && rest[i + 1]) allowedDatabaseSha256.push(rest[i + 1]);
    else if (rest[i] === '--env-file' && rest[i + 1]) envFiles.push(path.resolve(rest[i + 1]));
    else {
      console.error(`Unknown or incomplete option: ${rest[i]}`);
      return 2;
    }
  }
  const result = verifyDistDirectory(target, {
    allowedDatabaseSha256,
    knownSecrets: collectKnownSecrets(envFiles),
  });
  for (const violation of result.violations) console.error(`VIOLATION ${violation.reason}: ${violation.path}`);
  console.log(`Scanned ${result.filesScanned} files, ${result.violations.length} violation(s).`);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runCli(process.argv.slice(2));
}
