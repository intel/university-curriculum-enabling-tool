// Copyright (C) 2025 Intel Corporation
// SPDX-License-Identifier: Apache-2.0

// Redaction for server logs (threat T7). Pure functions, no Node-only imports.

export const REDACTED = '[REDACTED]'

const MAX_STRING_CHARS = Number(process.env.UCET_LOG_MAX_FIELD_CHARS) || 500
const MAX_ARRAY_ITEMS = 20
const MAX_DEPTH = 4
const MAX_ERROR_MESSAGE_CHARS = 200

// Field-name matching rules, not credentials. The prefix lets client_secret, DB_PASSWORD and
// AZURE_OPENAI_API_KEY match (\b does not split at '_'). Keep in sync with log_security.py and log-redact.mjs.
const SENSITIVE_KEY_PARTS = [
  'api[_-]?key',
  'access[_-]?key',
  'private[_-]?key',
  'secret',
  'passw(?:or)?d',
  'token',
  'authorization',
  'credentials?',
  'session(?:[_-]?id)?',
  'cookie',
]
const SENSITIVE_KEYS = `[a-z0-9_-]{0,64}(?:${SENSITIVE_KEY_PARTS.join('|')})`

const REDACTIONS: Array<[RegExp, string]> = [
  [/\bhf_[A-Za-z0-9]{10,}/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`],
  [
    new RegExp(`(["']?\\b${SENSITIVE_KEYS}["']?\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s,;&}\\]"']+)`, 'gi'),
    `$1${REDACTED}`,
  ],
  [/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/\s:@]+(?::[^/\s@]*)?@/g, `$1${REDACTED}@`],
  [/(https?:\/\/[^\s?#"']+)\?[^\s"']*/g, `$1?${REDACTED}`],
]

// Absolute POSIX, drive-letter, UNC and file:// paths; only the final component is kept. A directory
// segment may hold up to 5 space-separated words ("Jane Doe", "My Course"); the last segment stops at
// whitespace. Keep identical to _PATH_RE in log_security.py and PATH_RE in log-redact.mjs.
const PATH_WORD = '[^\\s\\\\/:\'"<>|]+'
const PATH_SEGMENT = '(?:' + PATH_WORD + '(?: ' + PATH_WORD + '){0,4}(?=[\\\\/])|' + PATH_WORD + ')'
const PATH_TAIL = '(?:[\\\\/]' + PATH_SEGMENT + ')+'
const PATH_ROOTS =
  'home|Users|tmp|var|opt|usr|root|mnt|srv|etc|proc|media|app|data|Volumes|private|workspace'
const PATH_SOURCE = '(?<![\\w:/.-])(?:file:///?(?:[A-Za-z]:)?' + PATH_TAIL + '|/(?:' + PATH_ROOTS + ')' + PATH_TAIL + '|[A-Za-z]:' + PATH_TAIL + '|\\\\\\\\' + PATH_WORD + PATH_TAIL + ')'
const PATH_RE = new RegExp(PATH_SOURCE, 'g')

// Object keys whose values are user/document content and must never be logged verbatim.
const SENSITIVE_VALUE_KEYS = new Set(
  [
    'content',
    'text',
    'prompt',
    'query',
    'messages',
    'parts',
    'chunk',
    'chunks',
    'markdown',
    'document',
    'documents',
    'embedding',
    'embeddings',
    'body',
    'selectedsources',
    'sources',
    'courseinfo',
    'searchkeywords',
    'parseddata',
  ].map((k) => k.toLowerCase()),
)
const SECRET_KEY_RE = new RegExp(`^${SENSITIVE_KEYS}$`, 'i')

export function debugEnabled(): boolean {
  return ['1', 'true', 'yes'].includes((process.env.UCET_DEBUG || '').trim().toLowerCase())
}

function shortenPath(match: string): string {
  const base = match
    .replace(/[/\\]+$/, '')
    .split(/[\\/]/)
    .pop()
  return base ? `<path>/${base}` : '<path>'
}

export function redactString(value: string, maxChars: number = MAX_STRING_CHARS): string {
  // Bound the input first so regex cost stays small for huge strings.
  const originalLength = value.length
  let text = maxChars > 0 ? value.slice(0, maxChars * 4) : value
  for (const [pattern, replacement] of REDACTIONS) text = text.replace(pattern, replacement)
  text = text.replace(PATH_RE, shortenPath)
  if (maxChars > 0 && (text.length > maxChars || originalLength > maxChars * 4)) {
    text = `${text.slice(0, maxChars)}...[truncated ${originalLength - maxChars} chars]`
  }
  return text
}

function describeContent(value: unknown): string {
  if (typeof value === 'string') return `${REDACTED}: ${value.length} chars`
  if (Array.isArray(value)) return `${REDACTED}: ${value.length} items`
  if (value && typeof value === 'object') return `${REDACTED}: object`
  return REDACTED
}

function describeError(error: Error, depth: number, seen: WeakSet<object>): string {
  const detail = debugEnabled() && error.stack ? error.stack : error.message
  let text = `${error.name}: ${redactString(detail)}`
  const cause = (error as { cause?: unknown }).cause
  if (cause !== undefined && depth < MAX_DEPTH) {
    const sanitized = sanitizeValue(cause, depth + 1, seen)
    text += ` [cause: ${typeof sanitized === 'string' ? sanitized : '[Object]'}]`
  }
  return text
}

export function sanitizeValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return redactString(value)
  if (typeof value !== 'object') return typeof value === 'function' ? '[Function]' : value

  if (value instanceof Error) return describeError(value, depth, seen)
  // Summarise non-plain objects; enumerating them yields {} or one entry per element (embeddings, Buffers).
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString()
  if (value instanceof Map) return `[Map: ${value.size} entries]`
  if (value instanceof Set) return `[Set: ${value.size} items]`
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return `[${value.constructor.name}: ${value.byteLength} bytes]`
  }
  if (seen.has(value)) return '[Circular]'
  if (depth >= MAX_DEPTH) return '[Object]'
  seen.add(value)

  if (Array.isArray(value)) {
    const items = value
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => sanitizeValue(item, depth + 1, seen))
    if (value.length > MAX_ARRAY_ITEMS) items.push(`...[${value.length - MAX_ARRAY_ITEMS} more]`)
    return items
  }

  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(key)) out[key] = REDACTED
    else if (SENSITIVE_VALUE_KEYS.has(key.toLowerCase())) out[key] = describeContent(val)
    else out[key] = sanitizeValue(val, depth + 1, seen)
  }
  return out
}

// Opaque reference returned to clients so a failure can be matched to a redacted log line.
export function newErrorId(): string {
  return globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12)
}

// Logs the failure server-side (redacted) and returns a client-safe payload.
export function publicError(
  scope: string,
  error: unknown,
  message = 'An internal error occurred.',
): { error: string; errorId: string } {
  const errorId = newErrorId()
  const name = error instanceof Error ? error.name : typeof error
  const detail = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const summary = detail ? `: ${redactString(detail, MAX_ERROR_MESSAGE_CHARS)}` : ''
  const line = `[${scope}] failed (${errorId}): ${name}${summary}`
  // The stack is only attached in debug mode.
  if (debugEnabled()) console.error(line, error)
  else console.error(line)
  return { error: message, errorId }
}
