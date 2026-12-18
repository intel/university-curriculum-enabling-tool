// Copyright (C) 2025 Intel Corporation
// SPDX-License-Identifier: Apache-2.0

// T7 - sensitive information disclosure through logs (frontend/server side).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installConsoleGuard } from '@/lib/logging/console-guard'
import { publicError, redactString, sanitizeValue } from '@/lib/logging/redact'

// Fixtures are assembled at runtime so static secret scanners don't flag them.
const CANARY_TOKEN = ['hf', 'CANARYT7abcdefghijklmnop0123456789'].join('_')
const CANARY_VALUE = ['CANARY', 'T7', 'value'].join('_')
const CANARY_BEARER = ['abcdefghijklmnop', '123456'].join('')
const CANARY_TEXT = 'CANARY_T7_PRIVATE_LECTURE_TEXT'
const CANARY_PATH = '/home/alice/secret-course/CANARY_T7_exam.pdf'

function fakeConsole() {
  const lines: unknown[][] = []
  const record = (...args: unknown[]) => void lines.push(args)
  const target = { log: record, info: record, warn: record, error: record, debug: record }
  return { target: target as unknown as Console, lines }
}

const dump = (lines: unknown[][]) => JSON.stringify(lines)

afterEach(() => {
  delete process.env.UCET_DEBUG
  vi.restoreAllMocks()
})

describe('redactString', () => {
  it.each([
    `token ${CANARY_TOKEN} failed`,
    `Authorization: Bearer ${CANARY_BEARER}`,
    `HF_TOKEN=${CANARY_VALUE}`,
    `apiKey: '${CANARY_VALUE}'`,
    `{"api_key": "${CANARY_VALUE}"}`,
    `PAYLOAD_SECRET=${CANARY_VALUE}`,
    `connect https://user:${CANARY_VALUE}@host/path`,
    `GET https://provider.example/v1?key=${CANARY_VALUE}`,
    // prefixed and compound secret names
    `client_secret=${CANARY_VALUE}`,
    `DB_PASSWORD=${CANARY_VALUE}`,
    `AZURE_OPENAI_API_KEY=${CANARY_VALUE}`,
    `private_key=${CANARY_VALUE}`,
    `session=${CANARY_VALUE}`,
    `x-api-key: ${CANARY_VALUE}`,
    `{"clientSecret": "${CANARY_VALUE}"}`,
    `Set-Cookie: sid=${CANARY_VALUE}`,
  ])('masks secrets in %s', (raw) => {
    const out = redactString(raw)
    expect(out).not.toContain(CANARY_VALUE)
    expect(out).not.toContain(CANARY_TOKEN)
    expect(out).not.toContain(CANARY_BEARER)
  })

  it('does not redact token counters', () => {
    const text = 'max_tokens=500 prompt_tokens: 12'
    expect(redactString(text)).toBe(text)
  })

  it.each([
    ['read C:\\Users\\Jane Doe\\Courses\\exam.pdf now', ['Jane', 'Doe', 'Courses']],
    ['open /home/alice/My Course/exam.pdf failed', ['alice', 'My Course']],
    ['open C:/Users/jane/Docs/exam.pdf failed', ['jane', 'Docs']],
    ['open file:///home/alice/private/exam.pdf failed', ['alice', 'private']],
    ['open file:///C:/Users/bob/private/exam.pdf failed', ['bob', 'private']],
    ['open \\\\srv\\share\\Team Docs\\exam.pdf failed', ['srv', 'share', 'Team']],
    ['open /app/uploads/private/exam.pdf failed', ['uploads', 'private']],
    ['open /data/private/exam.pdf failed', ['private']],
    ['open /Volumes/Backup/private/exam.pdf failed', ['Backup', 'private']],
    ['path="/home/alice/My Course/exam.pdf"', ['alice', 'My Course']],
  ])('keeps only the basename in %s', (raw, leaked) => {
    const out = redactString(raw)
    for (const fragment of leaked) expect(out).not.toContain(fragment)
    expect(out).toContain('<path>/exam.pdf')
  })

  it('keeps only the basename of absolute paths', () => {
    const out = redactString(`ENOENT: ${CANARY_PATH}`)
    expect(out).not.toContain('/home/alice')
    expect(out).toContain('CANARY_T7_exam.pdf')
    expect(redactString('read C:\\Users\\bob\\notes\\a.pdf')).not.toContain('bob')
  })

  it('does not mangle URLs or API routes', () => {
    const text = 'POST http://127.0.0.1:8016/upload 200 /api/chat'
    expect(redactString(text)).toBe(text)
  })

  it('truncates long content', () => {
    const out = redactString('A'.repeat(5000))
    expect(out.length).toBeLessThan(700)
    expect(out).toContain('truncated')
  })

  it('redacts huge input quickly', () => {
    const started = Date.now()
    const out = redactString('A'.repeat(5_000_000))
    expect(Date.now() - started).toBeLessThan(2000)
    expect(out.length).toBeLessThan(700)
  })
})

describe('sanitizeValue', () => {
  it('replaces content-bearing keys and secret keys', () => {
    const out = JSON.stringify(
      sanitizeValue({
        selectedModel: 'm',
        apiKey: CANARY_TOKEN,
        messages: [{ role: 'user', content: CANARY_TEXT }],
        selectedSources: [{ name: CANARY_TEXT }],
        nested: { text: CANARY_TEXT, count: 3 },
      }),
    )
    expect(out).not.toContain(CANARY_TEXT)
    expect(out).not.toContain(CANARY_TOKEN)
    expect(out).toContain('"count":3')
    expect(out).toContain('"selectedModel":"m"')
  })

  it('drops stack traces unless debug is enabled', () => {
    const err = new Error(`boom ${CANARY_PATH}`)
    const plain = String(sanitizeValue(err))
    expect(plain).not.toContain('/home/alice')
    expect(plain).not.toContain('at ')
    process.env.UCET_DEBUG = '1'
    expect(String(sanitizeValue(err))).not.toContain('/home/alice')
  })

  it('survives circular references', () => {
    const a: Record<string, unknown> = {}
    a.self = a
    expect(() => sanitizeValue(a)).not.toThrow()
  })

  it('redacts prefixed secret keys', () => {
    const out = JSON.stringify(
      sanitizeValue({
        client_secret: CANARY_VALUE,
        DB_PASSWORD: CANARY_VALUE,
        AZURE_OPENAI_API_KEY: CANARY_VALUE,
        privateKey: CANARY_VALUE,
        session: CANARY_VALUE,
        max_tokens: 500,
      }),
    )
    expect(out).not.toContain(CANARY_VALUE)
    expect(out).toContain('"max_tokens":500')
  })

  it('summarises Date, Map, Set and binary values instead of enumerating them', () => {
    const out = sanitizeValue({
      when: new Date('2026-01-02T03:04:05.000Z'),
      map: new Map([['a', 1]]),
      set: new Set([1, 2]),
      vector: new Float32Array(100_000),
      bytes: Buffer.alloc(1_000_000),
      buffer: new ArrayBuffer(8),
    }) as Record<string, unknown>
    expect(out.when).toBe('2026-01-02T03:04:05.000Z')
    expect(out.map).toBe('[Map: 1 entries]')
    expect(out.set).toBe('[Set: 2 items]')
    expect(out.vector).toMatch(/Float32Array: 400000 bytes/)
    expect(out.bytes).toMatch(/Buffer: 1000000 bytes/)
    expect(out.buffer).toBe('[ArrayBuffer: 8 bytes]')
  })

  it('keeps a sanitized error cause', () => {
    const err = new Error('outer', { cause: new Error(`inner ${CANARY_PATH} HF_TOKEN=${CANARY_TOKEN}`) })
    const out = String(sanitizeValue(err))
    expect(out).toContain('cause: Error: inner')
    expect(out).not.toContain('/home/alice')
    expect(out).not.toContain(CANARY_TOKEN)
  })
})

describe('console guard', () => {
  it('redacts secrets, paths and content in every method', () => {
    const { target, lines } = fakeConsole()
    installConsoleGuard(target)
    target.log(`leak ${CANARY_TOKEN} ${CANARY_PATH}`)
    target.error('failed', new Error(`bad ${CANARY_TOKEN}`))
    target.warn('req', { body: CANARY_TEXT, headers: { authorization: `Bearer ${CANARY_TOKEN}` } })
    const out = dump(lines)
    expect(out).not.toContain(CANARY_TOKEN)
    expect(out).not.toContain(CANARY_TEXT)
    expect(out).not.toContain('/home/alice')
  })

  it('suppresses DEBUG lines in production and keeps them when UCET_DEBUG=1', () => {
    const { target, lines } = fakeConsole()
    installConsoleGuard(target)
    target.log('DEBUG: chat messages', 3)
    target.debug('anything')
    expect(lines).toHaveLength(0)
    process.env.UCET_DEBUG = '1'
    target.log('DEBUG: chat messages', 3)
    expect(lines).toHaveLength(1)
  })

  it('is idempotent', () => {
    const { target, lines } = fakeConsole()
    installConsoleGuard(target)
    installConsoleGuard(target)
    target.log('once')
    expect(lines).toHaveLength(1)
  })
})

describe('publicError', () => {
  it('returns a generic payload and logs a redacted, capped message', () => {
    const { target, lines } = fakeConsole()
    installConsoleGuard(target)
    const spy = vi.spyOn(console, 'error').mockImplementation((...a) => void target.error(...a))
    const payload = publicError('t7', new Error(`boom ${CANARY_PATH} HF_TOKEN=${CANARY_TOKEN}`))
    expect(spy).toHaveBeenCalled()
    expect(JSON.stringify(payload)).not.toContain('boom')
    expect(JSON.stringify(payload)).not.toContain('/home/alice')
    expect(payload.errorId).toMatch(/^[0-9a-f]{12}$/)
    const logged = dump(lines)
    expect(logged).toContain('Error: boom')
    expect(logged).toContain(payload.errorId)
    expect(logged).not.toContain('/home/alice')
    expect(logged).not.toContain(CANARY_TOKEN)
    // only the formatted line is logged outside debug mode, with no stray empty argument
    expect(lines[0]).toHaveLength(1)
  })

  it('caps the logged message length', () => {
    const { target, lines } = fakeConsole()
    installConsoleGuard(target)
    vi.spyOn(console, 'error').mockImplementation((...a) => void target.error(...a))
    publicError('t7', new Error('x'.repeat(5000)))
    expect(dump(lines).length).toBeLessThan(700)
  })
})
