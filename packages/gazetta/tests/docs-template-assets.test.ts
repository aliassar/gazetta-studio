/**
 * #1390: docs/template-assets.md's TypeScript samples compile under `strict`,
 * its quickstart works in a new `gazetta init` project, and it doesn't
 * describe asset kinds, options or shapes that don't work on main as working.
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

  it('the quickstart writes width and height only when known, sets sizes, and says how to upload and place the image', () => {
    const quick = section('## Quickstart')
    expect(quick).not.toMatch(/width="\$\{[^}]*\?\? ''\}"/)
    expect(quick).not.toMatch(/height="\$\{[^}]*\?\? ''\}"/)
    expect(quick).toMatch(/sizes="/)
    expect(quick).toMatch(/asset library/)
    expect(quick).toMatch(/"template": "asset-hero"/)
  })

  it('lists what can be uploaded, and marks unbuilt kinds and options not available yet', () => {
    const helpers = section('## Schema helpers')
    for (const f of ['JPEG', 'PNG', 'SVG', 'GIF', 'MP3', 'FLAC', 'maxBytes']) expect(helpers).toContain(f)
    expect(helpers).toMatch(/video[^\n]*not available yet|not available yet[^\n]*video/i)
    expect(section('### `downloadable(options)`')).toMatch(/not available yet/i)
    expect(section('### `fontAsset(options)`')).toMatch(/not available yet/i)
    const embedded = section('### `embeddedAsset(options)`')
    expect(embedded).toMatch(/altOverride[^\n]*not available yet/)
    expect(embedded).toMatch(/focalPointOverride[^\n]*not available yet/)
    expect(embedded).not.toMatch(/altRequired[^\n]*warn/)
    expect(section('### `ResolvedFontAsset`')).toMatch(/not available yet/i)
  })

  it('describes resolved values as the resolver returns them', () => {
    const embedded = section('### `ResolvedEmbeddedAsset`')
    expect(embedded).not.toMatch(/absolute or root-relative/)
    expect(embedded).toMatch(/root-relative/)
    expect(embedded).toMatch(/400 px/)
    expect(embedded).not.toMatch(/haven't been generated yet/)
    expect(section('### `ResolvedDownloadableAsset`')).toMatch(/asset's name/)
    expect(doc).toContain('__missing__')
  })

  it('says how per-reference overrides are set today, and that custom fields skip asset fields', () => {
    const overrides = section('## Per-reference overrides')
    expect(overrides).toMatch(/components/)
    expect(overrides).toMatch(/not available yet/i)
    expect(section('## Custom field hookups')).toMatch(/can't be used on asset fields/)
  })

  it('the Content<T> section maps helper-built fields and shows readonly arrays', () => {
    const content = section('## Type utility: `Content<T>`')
    expect(content).toMatch(/embeddedAsset\(\)/)
    expect(content).toMatch(/readonly \{ photo: ResolvedEmbeddedAsset; caption: string \}\[\]/)
  })

  it('the crop sample makes picture and img block-level so aspect-ratio crops', () => {
    const crop = section('### Multiple aspect-ratio crops')
    expect(crop).toMatch(/<picture style="display: ?block; aspect-ratio: 16\/9"/)
    expect(crop).toMatch(/display: ?block; width: ?100%; height: ?100%/)
  })

  it("doesn't recommend downloadable() as working, nor link the design doc as a relative path", () => {
    expect(section('## Things to avoid')).not.toMatch(/Use `downloadable\(\)` for files/)
    expect(doc).not.toMatch(/\]\(\.\.\/\.claude\/rules\/design-media\.md\)/)
  })
})
