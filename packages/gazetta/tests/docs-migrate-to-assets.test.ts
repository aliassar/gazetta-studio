/**
 * #1384: the asset migration guide is docs/migrate-to-assets.md, its
 * TypeScript samples compile under `strict`, its content-edit command works
 * with GNU sed, and it doesn't describe steps or folders Gazetta doesn't have.
 *
 * Every ```ts block that starts with a `// templates/<name>/index.ts` line is
 * a whole template file; each is type-checked on its own.
 */
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { tempDir } from './_helpers/temp.js'

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoDir = resolve(pkgDir, '../..')
const docPath = resolve(repoDir, 'docs/migrate-to-assets.md')
const doc = existsSync(docPath) ? readFileSync(docPath, 'utf8') : ''

function templateBlocks(text: string): { path: string; code: string }[] {
  return [...text.matchAll(/```ts\n([\s\S]*?)```/g)]
    .map(m => ({ path: /^\/\/ (templates\/\S+\/index\.ts)\n/.exec(m[1])?.[1] ?? '', code: m[1] }))
    .filter(b => b.path)
}

function typeCheck(code: string, name: string): string[] {
  const root = tempDir(`docs-migrate-${name}-${process.pid}-${Date.now()}`)
  mkdirSync(root, { recursive: true })
  try {
    const file = join(root, 'index.ts')
    writeFileSync(file, code)
    const program = ts.createProgram([file], {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      types: [],
      paths: {
        gazetta: [resolve(pkgDir, 'src/index.ts')],
        'gazetta/schema': [resolve(pkgDir, 'src/schema/index.ts')],
      },
    })
    const sf = program.getSourceFile(file)!
    return [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)].map(d =>
      ts.flattenDiagnosticMessageText(d.messageText, '\n'),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('docs/migrate-to-assets.md (#1384)', () => {
  it('replaces docs/migration.md, and nothing links to the old name', () => {
    expect(existsSync(resolve(repoDir, 'docs/migration.md'))).toBe(false)
    expect(doc).not.toBe('')
    const linkers = ['AGENTS.md', 'docs/template-assets.md', 'docs/transform-adapters.md', 'docs/actor-scenarios.md']
    for (const f of linkers) {
      expect(readFileSync(resolve(repoDir, f), 'utf8'), f).not.toMatch(/(?<![-\w])migration\.md/)
    }
    const nav = readFileSync(resolve(repoDir, 'sites/gazetta.studio/scripts/docs-nav.json'), 'utf8')
    expect(nav).not.toContain('"migration.md"')
    expect(nav).toContain('"migrate-to-assets.md"')
  })

  it('has whole template samples, and each compiles under strict', () => {
    const blocks = templateBlocks(doc)
    expect(blocks.length).toBeGreaterThanOrEqual(2)
    for (const [i, b] of blocks.entries()) {
      expect(typeCheck(b.code, String(i)), b.path).toEqual([])
    }
  }, 120_000)

  it('the content-edit command rewrites page, translation and fragment manifests with GNU sed', () => {
    const block = /```sh\n([\s\S]*?)```/.exec(doc.slice(doc.indexOf('### 6.')))?.[1] ?? ''
    expect(block).toContain('find')
    expect(block).not.toMatch(/sed -i ''/)
    const root = tempDir(`docs-migrate-sed-${process.pid}-${Date.now()}`)
    const local = join(root, 'sites/main/targets/local')
    const before = '{ "image": "/images/hero.jpg" }\n'
    const files = ['pages/home/page.json', 'pages/home/page.fr.json', 'fragments/promo/fragment.json']
    try {
      for (const f of files) {
        mkdirSync(dirname(join(local, f)), { recursive: true })
        writeFileSync(join(local, f), before)
      }
      execFileSync('sh', ['-c', block.replaceAll('<name>', 'main')], { cwd: root })
      for (const f of files) {
        expect(readFileSync(join(local, f), 'utf8'), f).toContain('"image": { "_asset": "hero" }')
      }
      expect(existsSync(join(local, 'pages/home/page.json.bak'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("doesn't describe folders, shortcuts or checks Gazetta doesn't have", () => {
    expect(doc).not.toMatch(/public\//)
    expect(doc).not.toMatch(/sites\/<name>\/pages/)
    expect(doc).toContain('Ctrl+L')
    expect(doc).not.toMatch(/4 widths via sharp/)
    expect(doc).not.toMatch(/tsc --noEmit/)
    expect(doc).toContain('__missing__')
    expect(doc).not.toMatch(/SSR\s+per request/)
    expect(doc).not.toMatch(/sed -i ''/)
    expect(doc).not.toMatch(/\.claude\/rules\/design-media\.md/)
    expect(doc).not.toMatch(/name the asset `hero`/)
  })
})
