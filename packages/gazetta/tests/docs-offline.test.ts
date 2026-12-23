/**
 * #1386: docs/offline.md describes the admin's connection states, conflict
 * diff, pending edits and operator steps as the code behaves today.
 *
 * Where a claim names something the admin shows (banner text, diff column
 * headings, error toast), the test reads it from the admin source so the
 * doc and the screen can't drift apart.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const read = (p: string) => readFileSync(resolve(repoDir, p), 'utf8')
const doc = read('docs/offline.md')
const client = 'apps/admin/src/client'

function section(heading: string): string {
  const start = doc.indexOf(heading)
  expect(start, heading).toBeGreaterThan(-1)
  const rest = doc.slice(start + heading.length)
  const next = rest.search(/\n#{2,3} /)
  return next === -1 ? rest : rest.slice(0, next)
}

describe('docs/offline.md (#1386)', () => {
  it('lists only the connection states the banner renders, with what triggers them', () => {
    const states = section('### Connection state')
    // The store sets `reconnecting` and `online` in one synchronous call, so it never shows.
    expect(states).not.toMatch(/\|\s*Reconnecting\s*\|/)
    // Nothing reports request failures; only the browser's offline signal starts the checks.
    expect(states).not.toMatch(/recent request failed|probing the server/i)
    expect(states).toMatch(/browser reports/i)
    expect(states).toMatch(/three checks/i)
    const banner = read(`${client}/components/OfflineBanner.vue`)
    for (const text of ['Connection unstable', 'Offline', 'Check connection']) {
      expect(banner).toContain(text)
      expect(states).toContain(text)
    }
  })

  it('says a server outage with the network up shows no banner, and quotes the save error', () => {
    const toast = read(`${client}/stores/toast.ts`)
    expect(toast).toContain("'Cannot connect to server'")
    expect(section('### Connection state')).toContain('Cannot connect to server')
  })

  it('names the health route and says any non-2xx answer counts as a failure', () => {
    expect(read(`${client}/stores/connectionState.ts`)).toMatch(/\/admin\/api\/health/)
    expect(doc).not.toMatch(/`GET \/api\/health`/)
    expect(doc).toContain('/admin/api/health')
    expect(doc).not.toMatch(/returning errors \(5xx\)/)
    expect(doc).toMatch(/2xx/)
  })

  it('describes the conflict view as it is: page sections, Yours and Theirs', () => {
    const view = read(`${client}/components/ConflictDiffView.vue`)
    for (const col of ['Yours', 'Theirs']) expect(view).toContain(`<th>${col}</th>`)
    const conflict = section('### "Was edited by someone else"')
    expect(conflict).not.toMatch(/field-by-field|Title: 'Mine'/)
    expect(conflict).toMatch(/Yours/)
    expect(conflict).toMatch(/Theirs/)
    expect(conflict).toMatch(/Components/)
  })

  it('describes pending edits with the unsaved-changes dialog and per-component drafts', () => {
    const pending = section('### Pending edits across tabs and reload')
    expect(doc).not.toContain('_root')
    expect(pending).not.toMatch(/doesn't lose the others/)
    expect(pending).not.toMatch(/edits you left on `local` stay there/)
    expect(pending).not.toMatch(/same\* field|same field, the last/)
    expect(pending).toMatch(/Save \/ Don't Save \/ Cancel/)
    expect(pending).toMatch(/same component/)
  })

  it('tells operators the admin runs with gazetta admin, not gazetta serve or a static host', () => {
    const deploy = section('### What needs to be deployed')
    expect(deploy).not.toMatch(/`gazetta serve` or any static host/)
    expect(deploy).toMatch(/`gazetta build`/)
    expect(deploy).toMatch(/`gazetta admin`/)
    // The monorepo's `gazetta dev` serves the admin through Vite with the service worker off.
    expect(read('apps/admin/vite.config.ts')).toMatch(/devOptions: \{ enabled: false \}/)
    expect(doc).toMatch(/no service worker/i)
  })

  it('drops claims the code contradicts', () => {
    expect(doc).not.toMatch(/application\/javascript/)
    expect(doc).not.toMatch(/auth cookies/)
    expect(doc).not.toMatch(/audit ships in a future release|audit-log foundation ships/)
    expect(doc).not.toMatch(/content hash between your read/)
    expect(doc).not.toMatch(/precaches have\s+content-hashed filenames/)
    expect(doc).toMatch(/\(api\.md\)/)
  })
})
