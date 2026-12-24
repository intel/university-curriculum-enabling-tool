// Copyright (C) 2025 Intel Corporation
// SPDX-License-Identifier: Apache-2.0

// Same list as PASSTHROUGH_ENV_NAMES in scripts/process-manager.mjs (tests/security checks they match).
export const PASSTHROUGH_ENV_NAMES = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS',
  'HF_ENDPOINT', 'HF_HUB_OFFLINE', 'TRANSFORMERS_OFFLINE',
  'XDG_CACHE_HOME', 'XDG_CONFIG_HOME',
  'OMP_NUM_THREADS', 'CUDA_VISIBLE_DEVICES',
  'PYTHONIOENCODING', 'PYTHONUNBUFFERED',
]

const INHERITED_KEYS = new RegExp(
  '^(HOME|USER|USERNAME|USERPROFILE|LANG|LC_[A-Z_]+|TZ|TMPDIR|TEMP|TMP|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|' +
    'APPDATA|LOCALAPPDATA|UCET_[A-Z0-9_]+|OVMS_[A-Z_]+|PROVIDER_HOST|' +
    `${PASSTHROUGH_ENV_NAMES.join('|')})$`,
  'i',
)

// UCET_EXTRA_ENV=NAME1,NAME2 passes more variables, as it does for the services.
type EnvRecord = Record<string, string | undefined>

function extraNames(source: EnvRecord): Set<string> {
  const names = new Set<string>()
  for (const raw of (source.UCET_EXTRA_ENV ?? '').split(',')) {
    const name = raw.trim()
    if (/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) names.add(name.toLowerCase())
  }
  return names
}

// The model converter runs third-party tooling, so it gets only what it needs, never secrets such as PAYLOAD_SECRET.
export function buildConverterEnv(source: EnvRecord = process.env): NodeJS.ProcessEnv {
  const extra = extraNames(source)
  const env = {} as NodeJS.ProcessEnv
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && (INHERITED_KEYS.test(key) || extra.has(key.toLowerCase()))) env[key] = value
  }
  return env
}
