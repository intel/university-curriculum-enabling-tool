// Copyright (C) 2025 Intel Corporation
// SPDX-License-Identifier: Apache-2.0

/**
 * Provider Info API Endpoint
 *
 * This endpoint returns information about the currently configured AI provider.
 * Useful for debugging and verifying which provider is being used.
 */

import { NextResponse } from 'next/server'
import { getProviderInfo } from '@/lib/providers'
import { publicError } from '@/lib/logging/redact'

export async function GET() {
  try {
    const { providerName } = await getProviderInfo()

    return NextResponse.json({
      success: true,
      provider: {
        providerName, // 'ollama' or 'ovms' from database
      },
    })
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        ...publicError('provider-info', error, 'Failed to retrieve provider information.'),
      },
      { status: 500 },
    )
  }
}
