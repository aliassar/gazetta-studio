/**
 * #1381: docs/hooks.md says where hooks run, what each phase does when a
 * handler fails, and its TypeScript examples compile.
 *
 * Every ```ts block starts with a `// <path>` line naming the file it
 * belongs to. The blocks are written to a temp project and type-checked
 * under `strict` with `gazetta` resolved to this package's source.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoDir = resolve(pkgDir, '../..')
const doc = readFileSync(resolve(repoDir, 'docs/hooks.md'), 'utf8')

function tsBlocks(text: string): { path: string; code: string }[] {
  return [...text.matchAll(/```ts\n([\s\S]*?)```/g)].map(m => {
    const first = m[1].split('\n')[0]
    const path = /^\/\/ (\S+\.ts)\b/.exec(first)?.[1] ?? ''
    return { path, code: m[1] }
  })
}

function typeCheck(files: { path: string; code: string }[]): string[] {
  const root = mkdtempSync(join(tmpdir(), 'docs-hooks-'))
  try {
    writeFileSync(join(root, 'package.json'), '{"type":"module"}')
    const names: string[] = []
    for (const f of files) {
      const file = join(root, f.path)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, f.code)
      names.push(file)
    }
    const program = ts.createProgram(names, {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      jsx: ts.JsxEmit.ReactJSX,
      types: ['node'],
      typeRoots: [resolve(repoDir, 'node_modules/@types')],
      paths: { gazetta: [resolve(pkgDir, 'src/index.ts')] },
    })
    return names.flatMap(name => {
      const sf = program.getSourceFile(name)!
      return [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)].map(
        d => `${name.slice(root.length + 1)}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`,
      )
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('docs/hooks.md (#1381)', () => {
  it('names the commands that run hooks and says gazetta publish does not', () => {
    expect(doc).toMatch(/## Where hooks run/)
    expect(doc).toMatch(/`gazetta dev`/)
    expect(doc).toMatch(/`gazetta admin`/)
    expect(doc).toMatch(/`gazetta publish`[^.]*(doesn't|don't|do not|does not)[^.]*run/)
  })

  it('says which page and fragment writes skip beforeSave', () => {
    const where = doc.slice(doc.indexOf('## Where hooks run'))
    for (const action of ['creat', 'renam', 'archiv', 'restor']) {
      expect(where.toLowerCase(), action).toContain(action)
    }
  })

  it('says beforeUpload runs before sanitization and drops the uploaded-bytes copy example', () => {
    expect(doc).not.toMatch(/after sanitization/)
    expect(doc).toMatch(/before sanitiz/)
    expect(doc).not.toMatch(/backup bucket|copy uploaded bytes/i)
  })

  it('matches the recorded hook-fired event and does not claim failures log', () => {
    expect(doc).not.toMatch(/failed-render/)
    expect(doc).not.toMatch(/hookPhase|hookPriority/)
    expect(doc).toMatch(/`phase`/)
    expect(doc).toMatch(/`priority`/)
    expect(doc).not.toMatch(/failures log|timeout logs/)
    expect(doc).not.toMatch(/triggering principal's capabilities/)
  })

  it('has a column for what happens when a handler throws', () => {
    expect(doc).toMatch(/\| If the handler throws/)
  })

  it('starts every TypeScript block with the file it belongs to', () => {
    const blocks = tsBlocks(doc)
    expect(blocks.length).toBeGreaterThan(0)
    expect(blocks.filter(b => !b.path).map(b => b.code.split('\n')[0])).toEqual([])
  })

  it('every TypeScript block compiles under strict, and the HookContext block matches the exported type', () => {
    const blocks = tsBlocks(doc)
    const check = {
      path: 'check-hook-context.ts',
      code: [
        "import type { HookContext as Exported } from 'gazetta'",
        "import type { HookContext as Documented } from './hook-context.js'",
        'export const a = (x: Exported): Documented => x',
        'export const b = (x: Documented): Exported => x',
      ].join('\n'),
    }
    expect(blocks.some(b => b.path === 'hook-context.ts')).toBe(true)
    expect(typeCheck([...blocks, check])).toEqual([])
  }, 120_000)

  it('exports the payload types publish and upload handlers need', () => {
    const errors = typeCheck([
      {
        path: 'payload-types.ts',
        code: [
          'import type {',
          '  PublishItem, PublishHookResult, SaveResult, UploadHookAsset, UploadHookPayload, UploadHookResult,',
          '  Principal, HookLogger, ReadOnlySiteConfig,',
          "} from 'gazetta'",
          'export type All = [PublishItem, PublishHookResult, SaveResult<unknown>, UploadHookAsset, UploadHookPayload, UploadHookResult, Principal, HookLogger, ReadOnlySiteConfig]',
        ].join('\n'),
      },
    ])
    expect(errors).toEqual([])
  }, 120_000)
})
