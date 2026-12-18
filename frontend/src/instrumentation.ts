// Copyright (C) 2025 Intel Corporation
// SPDX-License-Identifier: Apache-2.0

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { installConsoleGuard } = await import('@/lib/logging/console-guard')
    installConsoleGuard()
  }
}
