// Copyright (C) 2025 Intel Corporation
// SPDX-License-Identifier: Apache-2.0

import { spawn, spawnSync } from 'child_process';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { toSafeLogPath } from './log-writer.mjs';
import { redactLine } from './log-redact.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const isWindows  = process.platform === 'win32';

// ── State persistence ─────────────────────────────────────────────────────────
const STATE_DIR  = path.join(__dirname, '..', '.process-manager');
const STATE_FILE = path.join(STATE_DIR, 'processes.json');
const LOG_DIR    = path.join(STATE_DIR, 'logs');
const LOG_WRITER = path.join(__dirname, 'log-writer.mjs');
const LOG_RETENTION_DAYS = Number(process.env.UCET_LOG_RETENTION_DAYS) || 14;

// Account name comes from the OS, not the environment; only plain account-name characters pass.
const ACCOUNT_NAME_RE = /^[A-Za-z0-9 ._-]{1,256}$/;

// Owner-only access (T7): chmod on POSIX, best-effort icacls on Windows.
let windowsAclApplied = false;
function restrictToOwner(dir) {
  if (!isWindows) {
    try { fs.chmodSync(dir, 0o700); } catch (_) {}
    return;
  }
  if (windowsAclApplied) return;
  let account = '';
  try {
    const username = os.userInfo().username;
    if (ACCOUNT_NAME_RE.test(username)) account = username;
  } catch (_) {}
  if (!account) {
    windowsAclApplied = true; // warn once
    console.warn('[ProcessManager] Skipping Windows ACL hardening: account name has unsupported characters');
    return;
  }
  windowsAclApplied = true;
  // SYSTEM (*S-1-5-18) and Administrators (*S-1-5-32-544) keep access so backup, AV and admin cleanup still work.
  // coverity[os_cmd_injection] account is allow-list checked above; the other arguments are constants; shell is off
  spawnSync('icacls', [
    STATE_DIR, '/inheritance:r',
    '/grant:r', `${account}:(OI)(CI)F`,
    '/grant:r', '*S-1-5-18:(OI)(CI)F',
    '/grant:r', '*S-1-5-32-544:(OI)(CI)F',
  ], {
    stdio: 'ignore',
    shell: false,
  });
}

function ensureDirectories() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(LOG_DIR,   { recursive: true, mode: 0o700 });
  restrictToOwner(STATE_DIR);
  restrictToOwner(LOG_DIR);
}

const pathKey = (p) => (isWindows ? path.resolve(p).toLowerCase() : path.resolve(p));

// Logs of running services; a writer still holds these open, so deleting one would swallow the output.
function activeLogFiles(state) {
  const active = new Set();
  for (const info of Object.values(state)) {
    if (!info || !isPidRunning(info.pid)) continue;
    for (const file of [info.outLog, info.errLog]) {
      if (typeof file === 'string' && file) active.add(pathKey(file));
    }
  }
  return active;
}

// Tightens permissions on existing logs and deletes files past the retention window, except in-use logs.
function pruneLogs(state) {
  const cutoff = Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const active = activeLogFiles(state);
  for (const entry of fs.readdirSync(LOG_DIR)) {
    const file = path.join(LOG_DIR, entry);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      if (stat.mtimeMs < cutoff && !active.has(pathKey(file))) fs.rmSync(file, { force: true });
      else if (!isWindows) fs.chmodSync(file, 0o600);
    } catch (_) {}
  }
}

const LOG_FILE_NAME_RE = /^[A-Za-z0-9_-]+\.(?:out|err)\.log$/;
const LOG_NAME_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.-';

// Only <LOG_DIR>/<safe-name>.(out|err).log is accepted, using the same check the writer applies so a bad
// path fails here, before the service starts. Each stream goes through a detached writer that redacts,
// caps and rotates the file.
function spawnLogWriter(file) {
  const name = typeof file === 'string' ? path.basename(file) : '';
  if (!LOG_FILE_NAME_RE.test(name)) throw new Error('Invalid log file name');
  toSafeLogPath(file, LOG_DIR); // throws unless the file sits directly in LOG_DIR
  // The argument is rebuilt from the constant LOG_DIR and allow-listed characters only.
  let safeName = '';
  for (const ch of name) safeName += LOG_NAME_CHARS[LOG_NAME_CHARS.indexOf(ch)];
  const safeFile = path.join(LOG_DIR, safeName);
  const writer = spawn(process.execPath, [LOG_WRITER, safeFile], {
    stdio:       ['pipe', 'ignore', 'pipe'],
    detached:    true,
    shell:       false,
    windowsHide: true,
  });
  // A dead writer breaks the service's output pipe, so make the cause visible.
  writer.on('error', (err) => {
    console.warn(`[ProcessManager] Log writer for '${name}' failed to run: ${err.message}`);
  });
  writer.on('exit', (code) => {
    if (code) console.warn(`[ProcessManager] Log writer for '${name}' exited with code ${code}`);
  });
  writer.stderr?.on('data', (data) => {
    console.warn(`[ProcessManager] Log writer for '${name}': ${redactLine(String(data).trim())}`);
  });
  writer.stderr?.unref?.();
  writer.unref();
  return writer;
}

function readState() {
  ensureDirectories();
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    }
  } catch (err) {
    console.warn(`[ProcessManager] Failed to read state file: ${err.message}`);
  }
  return {};
}

function writeState(state) {
  ensureDirectories();
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
  if (!isWindows) fs.chmodSync(STATE_FILE, 0o600);
}

// ── PID helpers ───────────────────────────────────────────────────────────────
function isPidRunning(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

const DIGIT_CHARS = '0123456789';

// Start time tells a managed process apart from a reused PID: clock ticks from /proc on Linux, FILETIME via
// PowerShell on Windows. Returns null when unavailable, which skips the check (see docs/guides/troubleshooting.md).
function getProcStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (isWindows) {
    // The PID is rebuilt from the constant digit table, so no input character reaches the command text.
    let safePid = '';
    for (const ch of String(pid)) {
      const index = DIGIT_CHARS.indexOf(ch);
      if (index < 0) return null;
      safePid += DIGIT_CHARS[index];
    }
    try {
      const result = spawnSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `(Get-Process -Id ${safePid}).StartTime.ToFileTimeUtc()`,
      ], { encoding: 'utf8', timeout: 10000, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      const out = String(result.stdout || '').trim();
      return /^\d+$/.test(out) ? out : null;
    } catch (_) {
      return null;
    }
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null;
  } catch (_) {
    return null;
  }
}

function isManagedPidRunning(info) {
  if (!info || !isPidRunning(info.pid)) return false;
  if (!info.procStart) return true;
  const current = getProcStartTime(info.pid);
  return current === null || current === info.procStart;
}

// ── Service environment (T6) ──────────────────────────────────────────────────
// Services get only the variables they need, never the launcher's full environment.
// Non-secret variables that proxies, custom CAs, offline or mirrored model hubs and runtime tuning depend on.
// frontend/src/lib/ovms/converter-env.ts keeps an identical list; tests/security/native-process.test.mjs checks they match.
export const PASSTHROUGH_ENV_NAMES = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS',
  'HF_ENDPOINT', 'HF_HUB_OFFLINE', 'TRANSFORMERS_OFFLINE',
  'XDG_CACHE_HOME', 'XDG_CONFIG_HOME',
  'OMP_NUM_THREADS', 'CUDA_VISIBLE_DEVICES',
  'PYTHONIOENCODING', 'PYTHONUNBUFFERED',
];

const BASE_ENV = new RegExp(
  '^(PATH|HOME|USER|LOGNAME|LANG|LC_[A-Z_]+|TZ|TMPDIR|TEMP|TMP|NODE_ENV|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|' +
  'USERPROFILE|USERNAME|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\\(X86\\)|NUMBER_OF_PROCESSORS|' +
  `PROCESSOR_ARCHITECTURE|HOMEDRIVE|HOMEPATH|UCET_[A-Z0-9_]+|${PASSTHROUGH_ENV_NAMES.join('|')})$`, 'i');

// UCET_EXTRA_ENV=NAME1,NAME2 passes more variables from the launcher to every service.
function extraPassthroughNames(source) {
  const names = new Set();
  for (const raw of String(source.UCET_EXTRA_ENV || '').split(',')) {
    const name = raw.trim();
    if (/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) names.add(name.toLowerCase());
  }
  return names;
}

const PYTHON_ENV = 'PYTHON(UNBUFFERED|IOENCODING|UTF8|DONTWRITEBYTECODE)';
const GPU_ENV =
  'LD_LIBRARY_PATH|ONEAPI_[A-Z_]+|SYCL_[A-Z_]+|ZES_[A-Z_]+|ZE_[A-Z_]+|SETVARS_[A-Z_]+|OCL_[A-Z_]+|UR_[A-Z_]+|IPEX_[A-Z_]+';

// HF_TOKEN reaches only the frontend and OVMS; PAYLOAD_SECRET only the frontend.
const SERVICE_ENV = {
  frontend: new RegExp(
    '^(PERSONA(_VIEW)?|HOSTNAME|HOST|PORT|PROVIDER(_[A-Z]+)*|PACKAGE_ROOT|DATABASE_URL|PAYLOAD_[A-Z_]+|HF_TOKEN|' +
    'STANDALONE_BUILD|IMAGES_DIRECTORY|NEXT_[A-Z_]+|RAG_[A-Z_]+|RERANK_[A-Z_]+|MAX_[A-Z_]+|OVMS_[A-Z_]+|' +
    'OLLAMA_[A-Z_]+|FASTAPI_[A-Z_]+|BACKEND_[A-Z_]+|FRONTEND_[A-Z_]+|ALLOWED_LLM_[A-Z_]+|LLM_[A-Z_]+|' +
    'ASSESSMENT_[A-Z_]+|RESPONSE_[A-Z_]+|DEBUG_[A-Z_]+)$', 'i'),
  // The backend loads BLIP from Hugging Face at start-up, so it needs the cache location but never the token.
  backend: new RegExp(`^(BACKEND_[A-Z_]+|FRONTEND_URL|MAX_REQUEST_BODY_BYTES|HF_HOME|HF_HUB_CACHE|${PYTHON_ENV})$`, 'i'),
  ollama:  new RegExp(`^(OLLAMA_[A-Z_]+|PROVIDER_HOST|${GPU_ENV})$`, 'i'),
  ovms:    new RegExp(
    `^(HF_[A-Z_]+|HUGGING[A-Z_]*|OVMS_[A-Z_]+|PROVIDER_HOST|TRANSFORMERS_[A-Z_]+|TOKENIZERS_[A-Z_]+|${PYTHON_ENV}|${GPU_ENV})$`, 'i'),
};

const ENV_KEY_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_()';

// Rebuilds a value character by character, dropping NUL and other control characters that no
// environment block can hold; tabs are kept. Breaks the taint chain for the spawn() env sink.
function copyEnvValue(value) {
  let copy = '';
  for (const ch of String(value)) {
    const code = ch.codePointAt(0);
    if (code === 9 || (code >= 32 && code !== 127)) copy += ch;
  }
  return copy;
}

function copyEnvKey(key) {
  let copy = '';
  for (const ch of key) {
    const index = ENV_KEY_CHARS.indexOf(ch);
    if (index < 0) return '';
    copy += ENV_KEY_CHARS[index];
  }
  return copy;
}

const logName = (name) => String(name).replace(/[^A-Za-z0-9_.-]/g, '?');

// Dropped names are warned about once per service. Names only, never values.
const warnedEnv = new Set();
function warnOnce(id, message) {
  if (warnedEnv.has(id)) return;
  warnedEnv.add(id);
  console.warn(`[ProcessManager] ${message}`);
}

// The launcher's environment (source) is filtered silently. Explicit entries (extra) are filtered too, so a
// caller cannot widen a service's secrets, but each dropped name is logged.
export function buildServiceEnv(name, extra = {}, source = process.env) {
  const target = {};
  const allowed = SERVICE_ENV[name];
  if (!allowed) {
    warnOnce(`service:${name}`, `Unknown service '${logName(name)}': only the base environment is passed`);
  }
  const userNames = extraPassthroughNames(source);
  const permitted = (key) => BASE_ENV.test(key) || (allowed && allowed.test(key)) || userNames.has(key.toLowerCase());
  const fill = (entries, explicit) => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined || value === null) continue;
      const safeKey = copyEnvKey(key);
      if (!safeKey) continue;
      if (!permitted(key)) {
        if (explicit) {
          warnOnce(`env:${name}:${safeKey}`, `Environment variable '${safeKey}' was not passed to '${logName(name)}'; allow it with UCET_EXTRA_ENV=${safeKey}`);
        }
        continue;
      }
      target[safeKey] = copyEnvValue(value);
    }
  };
  fill(source, false);
  fill(extra, true);
  return target;
}

function isRunningAsRoot() {
  return !isWindows && typeof process.getuid === 'function' && process.getuid() === 0;
}

// Administrator rights: `fltmc` only succeeds from an elevated token.
function isWindowsElevated() {
  if (!isWindows) return false;
  try {
    return spawnSync('fltmc', [], { stdio: 'ignore', shell: false, windowsHide: true }).status === 0;
  } catch (_) {
    return false;
  }
}

function getLogPaths(name) {
  const safeName = name.replace(/[^a-zA-Z0-9_\-]/g, '_');
  return {
    out: path.join(LOG_DIR, `${safeName}.out.log`),
    err: path.join(LOG_DIR, `${safeName}.err.log`),
  };
}

function getProcessMemory(pid) {
  if (!pid || !isPidRunning(pid)) return 0;
  if (isWindows) return 0;
  try {
    const statusPath = `/proc/${pid}/status`;
    if (fs.existsSync(statusPath)) {
      const content = fs.readFileSync(statusPath, 'utf8');
      const match   = content.match(/VmRSS:\s+(\d+)\s+kB/);
      if (match) return parseInt(match[1], 10) * 1024;
    }
  } catch (_) {}
  return 0;
}

// ── Windows kill ──────────────────────────────────────────────────────────────
function killWindowsPid(pid, name) {
  console.log(`[ProcessManager] Killing '${name}' (PID: ${pid}) via taskkill`);
  const result = spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
    stdio: 'ignore',
    shell: false,
  });
  if (result.status !== 0 && result.status !== 128) {
    console.warn(
      `[ProcessManager] taskkill returned ${result.status} for '${name}' (PID: ${pid})`
    );
  }
}

// ── Graceful kill ─────────────────────────────────────────────────────────────
function killPidGracefully(pid, name) {
  if (isWindows) {
    killWindowsPid(pid, name);
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const TIMEOUT_MS = 5000;
    console.log(`[ProcessManager] Sending SIGTERM to '${name}' (PID: ${pid})`);

    try {
      process.kill(pid, 'SIGTERM');
    } catch (err) {
      if (err.code === 'ESRCH') return resolve();
      return reject(err);
    }

    const start = Date.now();
    const poll  = setInterval(() => {
      if (!isPidRunning(pid)) {
        clearInterval(poll);
        console.log(`[ProcessManager] '${name}' stopped gracefully`);
        return resolve();
      }
      if (Date.now() - start > TIMEOUT_MS) {
        clearInterval(poll);
        console.warn(`[ProcessManager] '${name}' did not stop in time, sending SIGKILL`);
        try { process.kill(pid, 'SIGKILL'); } catch (_) {}
        resolve();
      }
    }, 200);
  });
}

function loadEcosystemConfig(ecosystemPath) {
  const resolved = path.resolve(ecosystemPath);

  if (!fs.existsSync(resolved)) {
    throw new Error(`Ecosystem config not found: ${resolved}`);
  }

  // Anchor require to the config file itself so __dirname inside
  // the config = the directory containing the config file
  const requireFromConfig = createRequire(resolved);

  // Bust require cache so changes are picked up on re-runs
  if (requireFromConfig.cache) {
    delete requireFromConfig.cache[resolved];
  }

  const mod = requireFromConfig(resolved);
  if (!mod || !Array.isArray(mod.apps)) {
    throw new Error(`Invalid ecosystem config: missing apps array in ${resolved}`);
  }
  return mod;
}

// ── startProcess ──────────────────────────────────────────────────────────────
export function startProcess(options) {
  return new Promise((resolve) => {
    const {
      name,
      script,
      interpreter,
      args      = [],
      cwd       = process.cwd(),
      env       = {},
      namespace = 'default',
    } = options;

    if (!name || !script) {
      return resolve({ success: false, error: 'name and script are required' });
    }

    if (isRunningAsRoot() && process.env.UCET_ALLOW_ROOT !== '1') {
      return resolve({
        success: false,
        error: 'Refusing to start services as root. Run as an unprivileged user, or set UCET_ALLOW_ROOT=1 to override.',
      });
    }
    if (isWindowsElevated()) {
      warnOnce('elevated', 'Running as Administrator; services inherit elevated rights. Prefer a standard user account.');
    }

    const state = readState();

    // Already running - skip
    if (state[name] && isManagedPidRunning(state[name])) {
      console.log(
        `[ProcessManager] '${name}' already running (PID: ${state[name].pid})`
      );
      return resolve({ success: true, pid: state[name].pid, alreadyRunning: true });
    }

    const isJsFile = typeof script === 'string' && script.endsWith('.js');
    const defaultInterpreter = isJsFile ? process.execPath : null;
    const resolvedInterpreter = interpreter || defaultInterpreter;

    const executable = resolvedInterpreter || script;
    const spawnArgs  = resolvedInterpreter ? [script, ...args] : [...args];
    // Final copy for spawn(): names come from the constant key table, values lose control characters.
    const mergedEnv  = {};
    for (const [key, value] of Object.entries(buildServiceEnv(name, env, process.env))) {
      let safeKey = '';
      for (const ch of key) {
        const index = ENV_KEY_CHARS.indexOf(ch);
        if (index < 0) { safeKey = ''; break; }
        safeKey += ENV_KEY_CHARS[index];
      }
      if (!safeKey) continue;
      let safeValue = '';
      for (const ch of String(value)) {
        const code = ch.codePointAt(0);
        if (code === 9 || (code >= 32 && code !== 127)) safeValue += String.fromCodePoint(code);
      }
      mergedEnv[safeKey] = safeValue;
    }

    const { out: outLog, err: errLog } = getLogPaths(name);

    let outWriter, errWriter;
    try {
      pruneLogs(state);
      outWriter = spawnLogWriter(outLog);
      errWriter = spawnLogWriter(errLog);
    } catch (e) {
      if (outWriter) outWriter.stdin.destroy();
      return resolve({ success: false, error: `Failed to start log writer: ${e.message}` });
    }

    let child;
    try {
      child = spawn(executable, spawnArgs, {
        cwd,
        env:         mergedEnv,
        stdio:       ['ignore', outWriter.stdin, errWriter.stdin],
        detached:    true,
        shell:       false,
        windowsHide: true,
      });
    } catch (e) {
      outWriter.stdin.destroy();
      errWriter.stdin.destroy();
      return resolve({ success: false, error: `Failed to spawn: ${e.message}` });
    }

    child.unref();
    // The child holds its own copy; closing ours lets the writers see EOF when it exits.
    outWriter.stdin.destroy();
    errWriter.stdin.destroy();

    const pid = child.pid;
    if (!pid) {
      return resolve({ success: false, error: 'Failed to get PID after spawn' });
    }

    state[name] = {
      name,
      pid,
      script,
      interpreter: interpreter || null,
      args,
      cwd,
      namespace,
      status:     'online',
      procStart:  getProcStartTime(pid),
      pm_uptime:  Date.now(),
      created_at: Date.now(),
      outLog,
      errLog,
    };
    writeState(state);

    console.log(`[ProcessManager] Started '${name}' (PID: ${pid})`);
    resolve({ success: true, pid });
  });
}

// ── stopProcess ───────────────────────────────────────────────────────────────
export async function stopProcess(name, options = {}) {
  const { namespace } = options;
  const state = readState();

  let namesToStop = [];
  if (name === 'all') {
    namesToStop = Object.keys(state).filter(
      (n) => !namespace || state[n].namespace === namespace
    );
  } else {
    if (!state[name]) {
      console.warn(`[ProcessManager] '${name}' not found in state`);
      return { success: true };
    }
    namesToStop = [name];
  }

  if (namesToStop.length === 0) {
    console.log('[ProcessManager] No processes to stop');
    return { success: true };
  }

  const errors = [];

  for (const n of namesToStop) {
    const info = state[n];
    if (!info) continue;

    if (isManagedPidRunning(info)) {
      try {
        await killPidGracefully(info.pid, n);
      } catch (err) {
        errors.push(`Failed to stop '${n}': ${err.message}`);
      }
    } else {
      console.log(`[ProcessManager] '${n}' is not running`);
    }

    state[n] = { ...info, status: 'stopped', pid: null };
  }

  writeState(state);
  return errors.length > 0
    ? { success: false, error: errors.join('; ') }
    : { success: true };
}

// ── deleteProcess ─────────────────────────────────────────────────────────────
export async function deleteProcess(name, options = {}) {
  await stopProcess(name, options);

  const state = readState();
  const { namespace } = options;

  if (name === 'all') {
    for (const n of Object.keys(state)) {
      if (!namespace || state[n].namespace === namespace) {
        delete state[n];
      }
    }
  } else {
    delete state[name];
  }

  writeState(state);
  console.log(`[ProcessManager] Deleted '${name}'`);
  return { success: true };
}

// ── killDaemon ────────────────────────────────────────────────────────────────
export async function killDaemon() {
  console.log('[ProcessManager] Killing all managed processes...');

  const state = readState();
  if (Object.keys(state).length === 0) {
    console.log('[ProcessManager] No processes to stop');
    console.log('[ProcessManager] All processes stopped and state cleared.');
    return { success: true };
  }

  await stopProcess('all');
  writeState({});

  console.log('[ProcessManager] All processes stopped and state cleared.');
  return { success: true };
}

// ── listProcesses ─────────────────────────────────────────────────────────────
export function listProcesses(options = {}) {
  const { namespace } = options;
  const state = readState();

  const entries = Object.values(state).filter(
    (info) => !namespace || info.namespace === namespace
  );

  // Reconcile status with actual running PIDs
  let stateChanged = false;
  for (const info of entries) {
    const alive = isManagedPidRunning(info);
    if (info.status === 'online' && !alive) {
      state[info.name].status = 'stopped';
      info.status = 'stopped';
      stateChanged = true;
    }
  }
  if (stateChanged) writeState(state);

  // Return PM2-compatible shape so utils.mjs needs no changes
  return entries.map((info) => ({
    name:    info.name,
    pm_id:   info.pid || 0,
    pid:     info.pid || 0,
    pm2_env: {
      status:          info.status,
      namespace:       info.namespace || 'default',
      pm_uptime:       info.pm_uptime  || 0,
      created_at:      info.created_at || 0,
      pm_out_log_path: info.outLog || '',
      pm_err_log_path: info.errLog || '',
    },
    monit: {
      memory: getProcessMemory(info.pid),
      cpu:    0,
    },
  }));
}

// ── startEcosystem ────────────────────────────────────────────────────────────
export async function startEcosystem(ecosystemPath, options = {}) {
  const { only, namespace: nsOverride } = options;

  let config;
  try {
    config = loadEcosystemConfig(ecosystemPath);
  } catch (err) {
    throw new Error(`Failed to load ecosystem config: ${err.message}`);
  }

  const apps = config.apps || [];
  if (apps.length === 0) {
    throw new Error('No apps defined in ecosystem config');
  }

  const errors = [];

  for (const app of apps) {
    if (only && app.name !== only) continue;

    const namespace  = app.namespace || nsOverride || 'default';
    const cwd        = app.cwd || path.dirname(ecosystemPath);
    const interpreter = app.interpreter || null;
    const script     = app.script;

    const env = {
      ...(app.env || {}),
      NODE_ENV: app.env?.NODE_ENV || 'production',
    };

    const args = app.args
      ? Array.isArray(app.args)
        ? app.args
        : String(app.args).split(' ')
      : [];

    console.log(`[ProcessManager] Starting '${app.name}' from ecosystem config`);

    const result = await startProcess({
      name: app.name,
      script,
      interpreter,
      args,
      cwd,
      env,
      namespace,
    });

    if (!result.success && !result.alreadyRunning) {
      errors.push(`Failed to start '${app.name}': ${result.error}`);
    }
  }

  if (errors.length > 0) {
    throw new Error(errors.join('; '));
  }

  return { success: true };
}