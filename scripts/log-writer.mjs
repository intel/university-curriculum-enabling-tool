// Copyright (C) 2025 Intel Corporation
// SPDX-License-Identifier: Apache-2.0

// Log sink for one managed service stream: reads stdin, redacts each line, and writes an
// owner-only (0600), size-capped, rotating file (threat T7).
// Usage: node log-writer.mjs <logFile>

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { redactLine } from './log-redact.mjs';

// Same location process-manager.mjs writes service logs to.
const LOG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.process-manager', 'logs');
const LOG_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.log$/;

// Directory identity for comparison: symlinks resolved where possible, case-folded on Windows.
function canonicalDir(dir) {
  const resolved = path.resolve(dir);
  let real = resolved;
  try { real = fs.realpathSync.native(resolved); } catch (_) { /* not created yet */ }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

// Rejects traversal and odd names, optionally pins the file to baseDir, and returns the absolute path.
export function toSafeLogPath(file, baseDir) {
  if (typeof file !== 'string' || file.length === 0 || file.includes('\0')) {
    throw new Error('Invalid log file path');
  }
  const resolved = path.resolve(file);
  const name = path.basename(resolved);
  if (!LOG_NAME_RE.test(name) || name.includes('..')) throw new Error('Invalid log file name');
  if (baseDir) {
    const actual = canonicalDir(path.dirname(resolved));
    const expected = canonicalDir(baseDir);
    if (actual !== expected) {
      throw new Error(`Log file directory '${actual}' is not the allowed log directory '${expected}'`);
    }
  }
  return resolved;
}

const NAME_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.-';
const DIR_CHARS = `${NAME_CHARS} /\\:~+@()`;

// Rebuilds the text from the allow-list itself, so only vetted characters reach the file calls.
function copyAllowed(text, allowed) {
  let out = '';
  for (const ch of text) {
    const i = allowed.indexOf(ch);
    if (i < 0) throw new Error('Invalid log file path');
    out += allowed[i];
  }
  return out;
}

const MAX_BYTES = Number(process.env.UCET_LOG_MAX_BYTES) || 5 * 1024 * 1024;
const BACKUPS = Number(process.env.UCET_LOG_BACKUP_COUNT) || 3;
const MAX_PENDING_CHARS = 16 * 1024;

export class RotatingSink {
  constructor(file, maxBytes = MAX_BYTES, backups = BACKUPS) {
    const resolved = toSafeLogPath(file);
    const dir = path.dirname(resolved);
    // The service log directory is a constant; any other directory must consist of plain path characters.
    const safeDir = canonicalDir(dir) === canonicalDir(LOG_DIR) ? LOG_DIR : copyAllowed(dir, DIR_CHARS);
    this.file = path.join(safeDir, copyAllowed(path.basename(resolved), NAME_CHARS));
    this.maxBytes = maxBytes;
    this.backups = backups;
    this.open();
  }

  open() {
    this.fd = fs.openSync(this.file, 'a', 0o600);
    try { fs.fchmodSync(this.fd, 0o600); } catch (_) { /* non-POSIX */ }
    this.size = fs.fstatSync(this.fd).size;
  }

  rotate() {
    fs.closeSync(this.fd);
    fs.rmSync(`${this.file}.${this.backups}`, { force: true });
    for (let i = this.backups - 1; i >= 1; i--) {
      if (fs.existsSync(`${this.file}.${i}`)) fs.renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`);
    }
    if (this.backups > 0) fs.renameSync(this.file, `${this.file}.1`);
    else fs.rmSync(this.file, { force: true });
    this.open();
  }

  write(line) {
    const data = Buffer.from(`${line}\n`, 'utf8');
    if (this.size > 0 && this.size + data.length > this.maxBytes) this.rotate();
    fs.writeSync(this.fd, data);
    this.size += data.length;
  }

  close() {
    try { fs.closeSync(this.fd); } catch (_) { /* already closed */ }
  }
}

export function pump(stream, sink) {
  let pending = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    pending += chunk;
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const line of lines) sink.write(redactLine(line.replace(/\r$/, '')));
    if (pending.length > MAX_PENDING_CHARS) {
      sink.write(redactLine(pending));
      pending = '';
    }
  });
  return new Promise((resolve) => {
    const done = () => {
      if (pending) sink.write(redactLine(pending));
      pending = '';
      resolve();
    };
    stream.on('end', done);
    stream.on('close', done);
    stream.on('error', done);
  });
}

// Writes the reason to stderr (the process manager relays it) before exiting non-zero.
function fail(message) {
  process.stderr.write(`[log-writer] ${message}\n`, () => process.exit(2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The parent may be gone by now; a broken stderr must not kill the writer.
  process.stderr.on('error', () => {});
  const logFile = process.argv[2];

  let sink;
  try {
    if (!logFile) throw new Error('Usage: node log-writer.mjs <logFile>');
    sink = new RotatingSink(toSafeLogPath(logFile, LOG_DIR));
  } catch (err) {
    fail(err.message);
  }

  if (sink) {
    await pump(process.stdin, sink);
    sink.close();
  }
}
