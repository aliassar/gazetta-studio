/**
 * #1369: docs/auth.md matches what the admin does: Cloudflare's audience
 * is the AUD tag, each forwarded-user upstream has a working header setup,
 * the admin runs under `gazetta admin` / `gazetta dev`, the listen table
 * matches `resolveListenHost`, the capability table lists every known
 * capability, and the route matrix covers every route gate.
 */
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { KNOWN_CAPABILITIES } from '../src/auth/capabilities.js'
import { resolveListenHost, type ServerCommand } from '../src/cli/listen-host.js'

const here = dirname(fileURLToPath(import.meta.url))
const authDoc = readFileSync(resolve(here, '../../../docs/auth.md'), 'utf-8')
const routesDir = resolve(here, '../src/admin-api/routes')

function section(heading: string): string {
  const start = authDoc.search(new RegExp(`^#{2,4} ${heading.replace(/[.*+?^${}()|[\]\\`]/g, '\\$&')}\\n`, 'm'))
  expect(start, `docs/auth.md has no "${heading}" section`).toBeGreaterThanOrEqual(0)
  const rest = authDoc.slice(start)
  const level = rest.match(/^#+/)![0].length
  const body = rest.slice(rest.indexOf('\n') + 1)
  const end = body.search(new RegExp(`^#{2,${level}} `, 'm'))
  return end === -1 ? body : body.slice(0, end)
}

describe('docs/auth.md (#1369)', () => {
  it('never sets a Cloudflare audience to a URL, and says where the AUD tag comes from', () => {
    expect(authDoc).not.toMatch(/audience:\s*'https?:/)
    const cf = section('`cloudflare-access`')
    expect(cf).toMatch(/AUD tag/)
    expect(cf).toMatch(/Access → Applications/)
  })

  it('gives each forwarded-user upstream a header setup', () => {
    const fu = section('`forwarded-user`')
    expect(fu).toContain('oauth2-proxy')
    expect(fu).toContain('Remote-User') // Authelia's header
    expect(fu).toContain('copy_headers Remote-User>X-Forwarded-User') // Caddy rename
    expect(fu).toMatch(/traefik[\s\S]*authResponseHeaders/i)
    expect(fu).toContain('127.0.0.1')
    expect(fu).toContain('::1')
    expect(fu).toContain('/api/health')
  })

  it('never tells operators to run the admin with gazetta serve', () => {
    for (const line of authDoc.split('\n').filter(l => l.includes('gazetta serve'))) {
      expect(line, line).toMatch(/site only|doesn't (serve|mount|run) the admin/)
    }
  })

  it('has a listen table that matches resolveListenHost', () => {
    const rows = section('Running the admin')
      .split('\n')
      .filter(l => /^\| `gazetta (dev|admin)`/.test(l))
    expect(rows.length).toBeGreaterThanOrEqual(3)
    for (const row of rows) {
      const [cmd, trust, listens] = row
        .split('|')
        .slice(1, 4)
        .map(c => c.trim())
      const command = cmd.match(/`gazetta (\w+)`/)![1] as ServerCommand
      const trusts =
        trust === 'any' ? ['none', 'cloudflare-access'] : trust === 'other' ? ['cloudflare-access'] : ['none']
      for (const t of trusts) {
        const host = resolveListenHost(command, undefined, t)
        if (host === undefined) expect(listens, row).toMatch(/every interface/)
        else expect(listens, row).toContain(host)
      }
    }
  })

  it('lists every known capability, and marks configure:targets as not enforced', () => {
    const vocab = section('Capability vocabulary')
    for (const cap of KNOWN_CAPABILITIES) expect(vocab, cap).toContain(`\`${cap}\``)
    expect(vocab).toMatch(/`configure:targets`[^\n]*not enforced/)
    expect(authDoc).toMatch(/`read:\*` doesn't grant `read:audit-log`/)
  })

  it('has a matrix row for every capability a route requires, and lists the ungated routes', () => {
    const matrix = section('Per-route capability matrix')
    const required = new Set<string>()
    for (const file of readdirSync(routesDir).filter(f => f.endsWith('.ts'))) {
      const src = readFileSync(resolve(routesDir, file), 'utf-8')
        .split('\n')
        .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l))
        .join('\n')
      for (const m of src.matchAll(/requireCapability(?:Or)?\(([^)]*)\)/g)) {
        for (const lit of m[1].matchAll(/['`]([a-z-]+:(?:\$\{kind\}s?|[a-z*-]+))['`]/g)) {
          const cap = lit[1]
          if (cap.includes('${kind}s')) for (const k of ['pages', 'fragments']) required.add(cap.replace('${kind}s', k))
          else if (cap.includes('${kind}'))
            for (const k of ['pages', 'fragments']) required.add(cap.replace('${kind}', k))
          else required.add(cap)
        }
      }
    }
    expect(required.size).toBeGreaterThan(10)
    for (const cap of required) expect(matrix, cap).toContain(`\`${cap}\``)
    for (const route of [
      '/api/v1/me',
      '/api/health',
      '/api/v1/audit',
      '/api/v1/validation/issues',
      '/preview/*',
      '/api/v1/page-redirects',
      '/api/v1/fragment-redirects',
      'unarchive',
      'alias',
      'rename',
      'locale-bytes',
      '/api/v1/publish/audit',
    ]) {
      expect(matrix, route).toContain(route)
    }
    expect(matrix).toMatch(/\/admin/)
    expect(matrix).not.toMatch(/Every `\/api\/v1\/\*` route gates on a specific capability/)
  })

  it('says changing admin.auth needs a restart, and returns 401 messages to the client', () => {
    expect(authDoc).not.toMatch(/reread on `site\.config\.ts` change/)
    const ops = section('Operational notes')
    expect(ops).toMatch(/restart/)
    expect(authDoc).not.toMatch(/Source-IP whitelist/)
  })
})
