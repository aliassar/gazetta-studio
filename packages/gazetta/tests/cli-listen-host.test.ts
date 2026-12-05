import { describe, it, expect } from 'vitest'
import { authTrustOf, resolveListenHost, resolveListenPort } from '../src/cli/listen-host.js'

describe('resolveListenHost (#1074)', () => {
  it.each([
    ['dev', undefined, 'none', '127.0.0.1'],
    ['dev', undefined, 'forwarded-user', '127.0.0.1'],
    ['admin', undefined, 'none', '127.0.0.1'],
    ['admin', undefined, 'cloudflare-access', undefined],
    ['serve', undefined, 'none', undefined],
    ['dev', '0.0.0.0', 'none', '0.0.0.0'],
    ['admin', '127.0.0.1', 'forwarded-user', '127.0.0.1'],
    ['serve', '127.0.0.1', 'none', '127.0.0.1'],
  ] as const)('%s with --host %s and trust %s listens on %s', (command, flag, trust, expected) => {
    expect(resolveListenHost(command, flag, trust)).toBe(expected)
  })
})

describe('authTrustOf', () => {
  it.each([
    [undefined, 'none'],
    [{}, 'none'],
    [{ trust: 'none' }, 'none'],
    [{ trust: 'forwarded-user', header: 'x-user' }, 'forwarded-user'],
  ])('%j → %s', (block, expected) => {
    expect(authTrustOf(block)).toBe(expected)
  })
})

describe('resolveListenPort (#1326)', () => {
  it.each([
    ['serve', undefined, { PORT: '8080' }, 8080],
    ['admin', undefined, { PORT: '10000' }, 10000],
    ['serve', 4000, { PORT: '8080' }, 4000],
    ['serve', undefined, {}, 3000],
    ['admin', undefined, { PORT: '' }, 3000],
    // dev is a development server: a PORT left in the shell doesn't move it
    ['dev', undefined, { PORT: '8080' }, 3000],
    ['dev', 4000, { PORT: '8080' }, 4000],
  ] as const)('%s with -p %s and env %j listens on %s', (command, flag, env, expected) => {
    expect(resolveListenPort(command, flag, env)).toBe(expected)
  })

  it.each(['abc', '0', '65536', '80.5', '-1', '8080x'])('rejects PORT=%s with a message naming PORT', value => {
    expect(() => resolveListenPort('serve', undefined, { PORT: value })).toThrow(/PORT/)
  })

  it('ignores an invalid PORT when -p is given', () => {
    expect(resolveListenPort('serve', 4000, { PORT: 'abc' })).toBe(4000)
  })
})
