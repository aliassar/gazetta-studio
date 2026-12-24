/**
 * #1389: `docs/soft-delete.md` matches what the soft-delete code does.
 * Its 409 example must parse against the schema, its validator table must
 * list each validator's real stages, and it must not document a CLI flag
 * that doesn't exist.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PurgeBlockedSchema } from '../src/admin-api/schemas/archive.js'
import { referencedArchivedWithoutAlias } from '../src/validation/validators/referenced-archived-without-alias.js'
import { danglingAlias } from '../src/validation/validators/dangling-alias.js'
import { circularAlias } from '../src/validation/validators/circular-alias.js'
import { archiveNotSupportedOnTarget } from '../src/validation/validators/archive-not-supported-on-target.js'
import { aliasOfPointsToArchived } from '../src/validation/validators/aliasof-points-to-archived.js'

const docsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../docs')
const doc = readFileSync(resolve(docsDir, 'soft-delete.md'), 'utf-8')

/** Strip `//` comments so a jsonc example parses as JSON. */
function parseJsonc(text: string): unknown {
  return JSON.parse(text.replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/.*$/gm, ''))
}

describe('docs/soft-delete.md', () => {
  it('the purge 409 example parses against PurgeBlockedSchema', () => {
    const blocks = [...doc.matchAll(/```jsonc\n([\s\S]*?)```/g)].map(m => m[1])
    const example = blocks.find(b => b.includes('"DELETE_BLOCKED"'))
    expect(example, 'a DELETE_BLOCKED example').toBeDefined()
    const parsed = PurgeBlockedSchema.safeParse(parseJsonc(example!))
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true)
  })

  it("the validators table lists each validator's name and stages", () => {
    const validators = [
      referencedArchivedWithoutAlias,
      danglingAlias,
      circularAlias,
      archiveNotSupportedOnTarget,
      aliasOfPointsToArchived,
    ]
    for (const v of validators) {
      const row = doc.split('\n').find(l => l.startsWith(`| \`${v.name}\``))
      expect(row, `a row for ${v.name}`).toBeDefined()
      const stagesCell = row!.split('|')[2]
      const stages = stagesCell.split('+').map(s => s.trim())
      expect(stages.sort(), v.name).toEqual([...v.stages].sort())
    }
  })

  it('documents no CLI flag or design label that does not exist', () => {
    expect(doc).not.toContain('--filter')
    expect(doc).not.toContain('From hard-delete to soft-delete')
    expect(doc).not.toMatch(/\b(P8|Q4|Q7|Q8)\b/)
  })
})
