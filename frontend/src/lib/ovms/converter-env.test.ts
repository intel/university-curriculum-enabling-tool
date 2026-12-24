// Copyright (C) 2025 Intel Corporation
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { PASSTHROUGH_ENV_NAMES, buildConverterEnv } from './converter-env'

describe('buildConverterEnv', () => {
  it('never passes server secrets or unrelated variables', () => {
    const source: Record<string, string> = { DATABASE_URL: 'file:db', HOME: '/home/u' }
    for (const name of ['PAYLOAD_SECRET', 'AWS_SECRET_ACCESS_KEY']) source[name] = `value-${name}`
    const env = buildConverterEnv(source)
    expect(env).toEqual({ HOME: '/home/u' })
  })

  it('passes every proxy, CA, mirror, cache and Python I/O variable', () => {
    const source: Record<string, string> = {}
    for (const name of PASSTHROUGH_ENV_NAMES) source[name] = `value-${name}`
    expect(buildConverterEnv(source)).toEqual(source)
    for (const name of [
      'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'ALL_PROXY', 'HF_ENDPOINT', 'HF_HUB_OFFLINE',
      'XDG_CACHE_HOME', 'PYTHONIOENCODING', 'PYTHONUNBUFFERED',
    ]) {
      expect(PASSTHROUGH_ENV_NAMES).toContain(name)
    }
  })

  it('matches names case-insensitively, as Windows does', () => {
    expect(buildConverterEnv({ https_proxy: 'http://p:1' })).toEqual({ https_proxy: 'http://p:1' })
  })

  it('passes names listed in UCET_EXTRA_ENV and ignores invalid entries', () => {
    const env = buildConverterEnv({
      UCET_EXTRA_ENV: 'MY_TOOL_FLAG, bad name,;rm',
      MY_TOOL_FLAG: '1',
      OTHER: '2',
    })
    expect(env.MY_TOOL_FLAG).toBe('1')
    expect(env.OTHER).toBeUndefined()
  })
})
