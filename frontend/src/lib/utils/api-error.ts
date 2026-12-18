// Copyright (C) 2025 Intel Corporation
// SPDX-License-Identifier: Apache-2.0

// Formats an API error body ({ error, errorId }) so users can quote the reference to an operator.
export function formatApiError(body: unknown, fallback: string): string {
  if (!body || typeof body !== 'object') return fallback
  const { error, errorId } = body as { error?: unknown; errorId?: unknown }
  const message = typeof error === 'string' && error ? error : fallback
  return typeof errorId === 'string' && errorId ? `${message} (ref: ${errorId})` : message
}
