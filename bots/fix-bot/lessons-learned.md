# Fix-bot lessons learned

Cross-issue patterns from reviewer verdicts and maintainer
rejections. Loaded into Agent A's prompt every run; rewritten
monthly. The skip-list is empty, so these come from Agent B's
reject → retry → approve sequences.

---

## Recurring failure modes

### The runtime exercise must run outside the test harness

**Cited:** #1314, #1328 (rejected for this alone); #1262 (summary
missed `Mode:` and `Runtime exercise:` entirely).

Agent A reported "the component tests stand in for the exercise".
The contract forbids it: tests are the TDD spec; the exercise is
separate, throwaway proof.

**What Agent A should do:**
- For UI bugs, drive the real admin: run `npm run build`, then
  `gazetta dev` on a temp copy of `examples/starter` under the
  repo's `.tmp/` (outside the workspace its imports don't resolve),
  plus a throwaway Playwright script. Report
  the observed output before and after, then delete the `tmp-` file.
- Always emit `Mode:`, `Runtime exercise:` and `Wider suite:` with
  pass/total, rerunning the full suite after the last source edit.

### Sweep every place that states the old behavior

**Cited:** #1185 (design-deploy, design-provider-config, a JSDoc,
then a second code block in the same doc), #1193 (docs/offline.md
still promised "sends later" after the literal grep passed), #1149,
#1303, #1328 (design-validation status rows).

Grepping the one literal string misses paraphrases and sibling
sections.

**What Agent A should do:**
- Grep for the concept (`send|replay|comes back`, `raised at`,
  the issue number), across `docs/`, `.claude/rules/design-*.md`,
  JSDoc and UI copy. Re-read every hit in a doc you edit.
- Update stale "open bug #N" rows to "Fixed" in the same PR.
- Rerun `npm run docs:site` after any `docs/` edit.

### Scope a new check or cache dependency to what it depends on

**Cited:** #1149 (validator warned for every `cloudflare` target
while auditing one), #1303 (route fingerprint in every validator's
cache key made a route change re-run axe on all pages).

**What Agent A should do:**
- Pass the audited target or item into the check; don't inspect the
  whole site from a per-target audit.
- Key only the validators that read the input (`readsRoutes`), and
  add a test that an unrelated validator is not re-run.
- Check what a 5K-page site pays when the dependency changes.

### Follow the fixed output to its consumers

**Cited:** #1252 (shared bundles each inlined React, so hooks
broke despite the named exports now resolving), #1346 (resolver
returned the poster URL, but publish never copied the file).

A unit-level fix can leave the produced artifact broken downstream.

**What Agent A should do:**
- Test through the consumer: render a hook component with the
  shared modules; publish to a second storage and check the file.
- List every function that enumerates an entity's files before
  adding a new file kind.

### CLI tests run `dist/`

**Cited:** #1185, #1252.

A stale `dist/` made new CLI tests pass on unfixed code. In the
revert check on anything that spawns the CLI, run `npm run build`
after reverting the fix and again after restoring it, so `dist/`
matches the source each run tests.

### The issue's claim may not match the code

**Cited:** #1232 (route is derived from the page name, so it can't
change independently), #1261 (`tailscale` refuses `roleMapping`).

Verify the claim at file:line; make docs follow the code, and say
so in `Discovered:`. Never delete an unrelated passing test to make
a diff cleaner (#1185).
