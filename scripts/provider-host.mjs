// Copyright (C) 2025 Intel Corporation
// SPDX-License-Identifier: Apache-2.0

export const DEFAULT_PROVIDER_HOST = '127.0.0.1:5950';

// PROVIDER_HOST reaches service environments and a generated .bat file, so only host:port is accepted.
export function sanitizeProviderHost(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  const match = /^([A-Za-z0-9.-]{1,253}):(\d{1,5})$/.exec(text);
  if (match) {
    const port = Number(match[2]);
    if (port >= 1024 && port <= 65535) return text;
  }
  if (text) console.warn(`Invalid PROVIDER_HOST rejected; using ${DEFAULT_PROVIDER_HOST}`);
  return DEFAULT_PROVIDER_HOST;
}
