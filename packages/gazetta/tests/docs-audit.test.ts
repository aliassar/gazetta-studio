/**
 * #1364: `docs/audit.md` matches what the audit code records and accepts.
 * Its config snippets must boot, its action and outcome tables must list
 * exactly what the code records, and its relative links must resolve.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AuditConfigSchema } from '../src/audit/config.js'
import { resolveAuthProviderFromManifest } from '../src/auth/index.js'
import { AuditActionSchema, AuditOutcomeSchema } from '../src/admin-api/schemas/audit.js'

const docsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../docs')
const doc = readFileSync(resolve(docsDir, 'audit.md'), 'utf-8')

const tsBlocks = [...doc.matchAll(/```ts\n([\s\S]*?)```/g)].map(m => m[1])

/** The object literal following `key: {` in a snippet, braces balanced. */
function objectAfter(block: string, key: string): string | undefined {
  const at = block.search(new RegExp(`\\b${key}:\\s*\\{`))
  if (at === -1) return undefined
  const open = block.indexOf('{', at)
  let depth = 0
  for (let i = open; i < block.length; i++) {
    if (block[i] === '{') depth++
    else if (block[i] === '}' && --depth === 0) return block.slice(open, i + 1)
  }
  return undefined
}

function evaluate(literal: string): unknown {
  return new Function(`return (${literal})`)()
}

/** Backticked first-column values of the markdown table under `heading`. */
function tableValues(heading: string): string[] {
  const start = doc.indexOf(heading)
  expect(start, `docs/audit.md has "${heading}"`).toBeGreaterThanOrEqual(0)
  const lines = doc.slice(start + heading.length).split('\n')
  const first = lines.findIndex(l => l.startsWith('|'))
  const values: string[] = []
  for (const line of lines.slice(first)) {
    if (!line.startsWith('|')) break
    const cell = line.split('|')[1].trim()
    const m = cell.match(/^`([^`]+)`$/)
    if (m) values.push(m[1])
  }
  return values
}

describe('docs/audit.md (#1364)', () => {
  const auditSnippets = tsBlocks.map(b => objectAfter(b, 'audit')).filter((s): s is string => s !== undefined)

  it('has admin.audit examples', () => {
    expect(auditSnippets.length).toBeGreaterThan(0)
  })

  it.each(auditSnippets.map(s => [s.split('\n')[1]?.trim() ?? s, s]))(
    'admin.audit example is a valid block: %s',
    (_label, snippet) => {
      const parsed = AuditConfigSchema.safeParse(evaluate(snippet))
      expect(parsed.success, parsed.success ? '' : parsed.error.message).toBe(true)
    },
  )

  it('every admin.auth example is a valid block', () => {
    const authSnippets = tsBlocks.map(b => objectAfter(b, 'auth')).filter((s): s is string => s !== undefined)
    expect(authSnippets.length).toBeGreaterThan(0)
    for (const snippet of authSnippets) {
      expect(() => resolveAuthProviderFromManifest(evaluate(snippet))).not.toThrow()
    }
  })

  it('lists every recorded action, and only those', () => {
    expect(new Set(tableValues('Recorded actions:'))).toEqual(new Set(AuditActionSchema.options))
  })

  it('lists every recorded outcome, and only those', () => {
    expect(new Set(tableValues('Recorded outcomes:'))).toEqual(new Set(AuditOutcomeSchema.options))
  })

  it('relative links resolve', () => {
    const links = [...doc.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)].map(m => m[1]).filter(l => !/^[a-z]+:/.test(l))
    for (const link of links) expect(existsSync(resolve(docsDir, link)), link).toBe(true)
  })
})
