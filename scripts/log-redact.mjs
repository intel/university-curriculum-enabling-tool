// Copyright (C) 2025 Intel Corporation
// SPDX-License-Identifier: Apache-2.0

// Redaction for service output captured by the process manager (threat T7).
// Keep the rules in sync with backend/log_security.py and frontend/src/lib/logging/redact.ts.

export const REDACTED = '[REDACTED]';

// Field-name matching rules, not credentials. The prefix lets client_secret, DB_PASSWORD and
// AZURE_OPENAI_API_KEY match (\b does not split at '_').
const REDACT_KEY_PATTERNS = [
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
];
const KEY_NAME_GROUP = `[a-z0-9_-]{0,64}(?:${REDACT_KEY_PATTERNS.join('|')})`;

const REDACTIONS = [
  [/\bhf_[A-Za-z0-9]{10,}/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`],
  [
    new RegExp(`(["']?\\b${KEY_NAME_GROUP}["']?\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s,;&}\\]"']+)`, 'gi'),
    `$1${REDACTED}`,
  ],
  [/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/\s:@]+(?::[^/\s@]*)?@/g, `$1${REDACTED}@`],
  [/(https?:\/\/[^\s?#"']+)\?[^\s"']*/g, `$1?${REDACTED}`],
];

// Absolute POSIX, drive-letter, UNC and file:// paths; only the final component is kept. A directory
// segment may hold up to 5 space-separated words ("Jane Doe", "My Course"); the last segment stops at
// whitespace. Keep identical to _PATH_RE in log_security.py and PATH_RE in redact.ts.
const PATH_WORD = '[^\\s\\\\/:\'"<>|]+';
const PATH_SEGMENT = '(?:' + PATH_WORD + '(?: ' + PATH_WORD + '){0,4}(?=[\\\\/])|' + PATH_WORD + ')';
const PATH_TAIL = '(?:[\\\\/]' + PATH_SEGMENT + ')+';
const PATH_ROOTS =
  'home|Users|tmp|var|opt|usr|root|mnt|srv|etc|proc|media|app|data|Volumes|private|workspace';
const PATH_SOURCE = '(?<![\\w:/.-])(?:file:///?(?:[A-Za-z]:)?' + PATH_TAIL + '|/(?:' + PATH_ROOTS + ')' + PATH_TAIL + '|[A-Za-z]:' + PATH_TAIL + '|\\\\\\\\' + PATH_WORD + PATH_TAIL + ')';
const PATH_RE = new RegExp(PATH_SOURCE, 'g');

function shortenPath(match) {
  const base = match.replace(/[/\\]+$/, '').split(/[\\/]/).pop();
  return base ? `<path>/${base}` : '<path>';
}

export function redactLine(line, maxChars = 4000) {
  // Bound the input first so regex cost stays small for huge lines.
  const originalLength = line.length;
  let text = maxChars > 0 ? line.slice(0, maxChars * 4) : line;
  for (const [pattern, replacement] of REDACTIONS) text = text.replace(pattern, replacement);
  text = text.replace(PATH_RE, shortenPath);
  if (maxChars > 0 && (text.length > maxChars || originalLength > maxChars * 4)) {
    text = `${text.slice(0, maxChars)}...[truncated ${originalLength - maxChars} chars]`;
  }
  return text;
}
