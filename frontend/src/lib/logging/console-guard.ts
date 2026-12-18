// Copyright (C) 2025 Intel Corporation
// SPDX-License-Identifier: Apache-2.0

import { debugEnabled, sanitizeValue } from '@/lib/logging/redact'

const INSTALLED = Symbol.for('ucet.console-guard')
const METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const

function isDebugLine(args: unknown[]): boolean {
  const first = args[0]
  return typeof first === 'string' && /^\s*(\[?DEBUG\b)/i.test(first)
}

// Redacts every server-side console call and drops DEBUG output unless UCET_DEBUG=1.
export function installConsoleGuard(target: Console = console): void {
  const flagged = target as unknown as Record<symbol, boolean>
  if (flagged[INSTALLED]) return
  flagged[INSTALLED] = true

  for (const method of METHODS) {
    const original = target[method].bind(target) as (...args: unknown[]) => void
    target[method] = (...args: unknown[]) => {
      if (!debugEnabled() && (method === 'debug' || isDebugLine(args))) return
      original(...args.map((arg) => sanitizeValue(arg)))
    }
  }
}
