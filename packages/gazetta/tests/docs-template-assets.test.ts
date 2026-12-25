/**
 * #1390: docs/template-assets.md's TypeScript samples compile under `strict`,
 * and its quickstart adds a new template instead of the hero `gazetta init`
 * already writes.
 *
 * Every ```ts block that starts with a `// templates/<name>/index.ts` line is
 * a whole template file; each is type-checked on its own.
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { tempDir } from './_helpers/temp.js'

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoDir = resolve(pkgDir, '../..')
const doc = readFileSync(resolve(repoDir, 'docs/template-assets.md'), 'utf8')

function templateBlocks(text: string): { path: string; code: string }[] {
  return [...text.matchAll(/```ts\n([\s\S]*?)```/g)]
    .map(m => ({ path: /^\/\/ (templates\/\S+\/index\.ts)\n/.exec(m[1])?.[1] ?? '', code: m[1] }))
    .filter(b => b.path)
}

function typeCheck(code: string, name: string): string[] {
  const root = tempDir(`docs-template-assets-${name}-${process.pid}-${Date.now()}`)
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

/** The text under a `## ` or `### ` heading, up to the next heading of any level. */
function section(heading: string): string {
  const start = doc.indexOf(`\n${heading}\n`)
  if (start < 0) throw new Error(`no "${heading}" section`)
  const rest = doc.slice(start + heading.length + 2)
  const end = rest.search(/\n#{2,3} /)
  return end < 0 ? rest : rest.slice(0, end)
}

describe('docs/template-assets.md (#1390)', () => {
  it('the quickstart is a new template file, not the hero gazetta init already writes', () => {
    const blocks = templateBlocks(section('## Quickstart'))
    expect(blocks.map(b => b.path)).toEqual(['templates/asset-hero/index.ts'])
  })

  it('has whole template samples (quickstart, optional asset, gallery), and each compiles under strict', () => {
    const blocks = templateBlocks(doc)
    expect(blocks.length).toBeGreaterThanOrEqual(3)
    for (const [i, b] of blocks.entries()) {
      expect(typeCheck(b.code, String(i)), b.path).toEqual([])
    }
  }, 120_000)
})
