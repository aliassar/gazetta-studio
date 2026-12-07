# dead-code-watcher — lessons learned

Cross-finding memory Agent A reads at the start of every
investigation. Rewritten monthly by [`compact.ts`](compact.ts) from
the reviewer-log — only recurring actionable patterns land here.
Git history preserves dropped lessons.

---

## 1. Un-export beats delete when the symbol has internal use

Knip flags an exported symbol; grep shows no external consumers,
but the declaration IS still referenced inside its own file. Drop
`export` and keep the declaration.

**Signal:** 3 first-attempt approves across 2 runs (refs:
47210051609, 47328576538), by shape:

- Same-file field / parameter type (2): `InfoReferenceRow` (field
  of the exported `InfoOutput`), `ComponentId` (used by
  `ComponentIdGenerator`).
- Same-file function caller (1): `branchAreaCandidates` (called by
  the same file's collector).

**Guidance:** grep the declaring file for internal uses BEFORE
proposing deletion. The diff is one word (drop `export`); the
commit message names both what un-exported AND why the
declaration survives ("un-export", not "remove").

## 2. Barrel re-export with no barrel consumers: delete the re-export, keep the definition

Knip flags a symbol re-exported from a barrel (`audit/index.ts`,
`alt/suggester.ts`). Consumers already import from the defining
module, so only the re-export line goes.

**Signal:** 3 first-attempt approves in run 47328576538 and
47210051609 (refs: 47210051609, 47328576538): `AIInvalidResponseError`
(re-export from `alt/suggester.ts`, defined in `ai/errors.ts`),
`SourceIpExtractionContext` and `AuditRetentionConfig` (audit
barrel; defined in `source-ip.ts` and `retention.ts`).

**Guidance:** confirm the real consumer imports from the defining
file, not the barrel. Delete the re-export and any import that
existed only to feed it; leave the definition. When sibling
symbols stay on the same barrel line, remove only the flagged one
— reviewers accepted the small asymmetry as harmless.

## 3. Verify BOTH public-surface paths before proposing removal

**Signal:** cited in every approval across the current window.

**Guidance:** a symbol is public if EITHER (1) its file's subpath
appears in `packages/gazetta/package.json`'s `exports` field
(`./schema`, `./format`, `./admin-api`, `./admin-api/schemas`,
`./providers/*`, `./workers/*`, etc.), OR (2) it's re-exported
from `packages/gazetta/src/index.ts` — how most operator-facing
factories reach consumers when the source file has no subpath.

Neither path → removal safe. Either path → file a `public-api`
skip-list entry. Private workspaces have no `exports` map, so
only path 2 applies: `apps/admin` (Vue SPA) and `@gazetta/bots`
(`private: true`). **Nuance:** `admin-api/schemas` IS a public
subpath, but its barrel curates which sub-modules re-export — a
schema file whose symbols aren't in that barrel isn't reachable
via the public subpath.
