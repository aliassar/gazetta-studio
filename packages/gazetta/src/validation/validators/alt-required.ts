/**
 * altRequired validator (Validation Cut 3).
 *
 * Walks the template schema of the page/fragment and each inline component,
 * finds fields declared as
 * `embeddedAsset({ altRequired: true })`, then for each `_asset` reference
 * in content at those paths verifies that the **resolved alt** is non-null.
 *
 * The resolved alt is the per-reference override (`{ _asset, alt }` — alt
 * field on the reference itself); when absent, the asset's own default alt
 * (read from `assets/{name}.asset.json`); when both null, the issue fires.
 *
 * Locked at `error` severity at every stage per design-validation.md:
 * "altRequired is `error` at save-delta + background; warns are not promoted
 *  (template author's intent IS the gate)."
 *
 * # SOLID lenses
 *
 *   - SRP: validator owns alt-resolution; the schema walker (`findAltRequiredPaths`)
 *     is its own module, testable in isolation.
 *   - DIP: depends on `loadTemplate` for the schema and `storage.exists` /
 *     `storage.readFile` for asset metadata. No direct coupling to a renderer.
 *   - OCP: adding new altRequired field shapes (e.g., a future `videoAsset`
 *     with required captions) is one new walker case + one validator branch.
 */
import { z } from 'zod'
import { loadTemplate } from '../../template-loader.js'
import type { FragmentManifest, PageManifest, StorageProvider } from '../../types.js'
import { componentsOf } from '../touched-components.js'
import type { Issue, Validator, ValidatorInput } from '../types.js'
import { findAltRequiredPaths, readEntriesAtPath } from '../alt-required-walker.js'

interface AssetRef {
  _asset?: string
  alt?: string
}

export const altRequired: Validator = {
  source: 'gazetta',
  name: 'altRequired',
  stages: ['save-delta', 'background', 'pre-publish', 'cli'] as const,

  defaultSeverity() {
    return 'error'
  },

  async validate(input: ValidatorInput): Promise<Issue[]> {
    const { scope, site, storage } = input
    if (scope.kind !== 'save-delta' && scope.kind !== 'background') return []
    const templatesDir = site.templatesDir
    if (!templatesDir) return []
    const itemPath = scope.item.itemPath

    if (scope.kind === 'background') return await checkManifest(itemPath, scope.manifest, storage, templatesDir)

    // Save-delta reports only gaps this save introduces: a gap the stored
    // manifest already had belongs to the background scan.
    const after = await checkManifest(itemPath, scope.after, storage, templatesDir)
    if (after.length === 0 || !scope.before) return after
    const existing = new Set((await checkManifest(itemPath, scope.before, storage, templatesDir)).map(issueKey))
    return after.filter(i => !existing.has(issueKey(i)))
  },
}

/** Array indices are left out, so a gap that moves in its array stays the same gap; the asset tells references apart, as in `--base`. */
function issueKey(issue: Issue): string {
  const noIndex = (path: string | undefined) => (path ?? '').replace(/\[\d+\]/g, '[]')
  return JSON.stringify([noIndex(issue.contentPath), noIndex(issue.field), issue.subject ?? ''])
}

/** The item's own template and content, then every inline component. */
async function checkManifest(
  itemPath: string,
  manifest: PageManifest | FragmentManifest,
  storage: StorageProvider,
  templatesDir: string,
): Promise<Issue[]> {
  const issues: Issue[] = []
  const altPaths = new Map<string, string[]>()
  for (const c of componentsOf(manifest)) {
    let paths = altPaths.get(c.template)
    if (!paths) {
      paths = await requiredAltPaths(storage, templatesDir, c.template)
      altPaths.set(c.template, paths)
    }
    for (const path of paths) {
      for (const entry of readEntriesAtPath(c.content, path)) {
        const ref = entry.value as AssetRef | null | undefined
        if (!ref || typeof ref !== 'object' || !ref._asset) continue
        // A per-reference alt satisfies it, '' (decorative) included.
        if (typeof ref.alt === 'string') continue
        if (typeof (await readAssetAlt(storage, ref._asset)) === 'string') continue
        const at = c.path ? `${c.path} → ${entry.path}` : entry.path
        issues.push({
          validator: 'altRequired',
          severity: 'error',
          message:
            `Asset "${ref._asset}" referenced at "${at}" requires alt text. ` +
            `Set alt on the reference, or set the asset's default alt.`,
          itemPath,
          // The item's own content keeps the field path as contentPath;
          // a component reports its name path, with the field beside it.
          // Path and asset tell two references apart for `--base` (#1756).
          ...(c.path ? { contentPath: c.path, field: entry.path } : { contentPath: entry.path }),
          subject: ref._asset,
        })
      }
    }
  }
  return issues
}

async function requiredAltPaths(storage: StorageProvider, templatesDir: string, name: string): Promise<string[]> {
  const tpl = await tryLoadTemplate(storage, templatesDir, name)
  if (!tpl) return [] // template missing — referenced-template-exists handles it
  const jsonSchema = await safeToJsonSchema(tpl.schema)
  return jsonSchema ? findAltRequiredPaths(jsonSchema) : []
}

async function tryLoadTemplate(
  storage: StorageProvider,
  templatesDir: string,
  name: string,
): Promise<{ schema: unknown } | null> {
  try {
    return await loadTemplate(storage, templatesDir, name)
  } catch {
    return null
  }
}

async function safeToJsonSchema(schema: unknown): Promise<Record<string, unknown> | null> {
  try {
    return z.toJSONSchema(schema as z.ZodType) as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * Read the asset's default alt from `assets/{name}.asset.json`. Returns
 * the alt string when set (including empty string for decorative); `null`
 * when the asset doesn't exist OR its alt is null/undefined.
 */
async function readAssetAlt(storage: StorageProvider, name: string): Promise<string | null> {
  const path = `assets/${name}.asset.json`
  try {
    if (!(await storage.exists(path))) return null
    const raw = await storage.readFile(path)
    const parsed = JSON.parse(raw) as { alt?: string | null }
    if (typeof parsed.alt === 'string') return parsed.alt
    return null
  } catch {
    return null
  }
}
