# Recipe: simplify

**Use when** audit-area's simplify lens marked the candidate
(`"recipe": "simplify"`). It proposes one refactor that keeps behaviour
the same (design-code-review.md S1, S2):

- an option, parameter or interface with one caller or none;
- a pass-through wrapper that only forwards a call;
- a near-duplicate of an existing helper, under team rule 15: extract
  shared code at 3+ callers, inline an abstraction with fewer. Logic
  whose copies must stay in step (permission checks, validation, path
  or name parsing) is extracted at the second copy.

**Not for**:

- **Rule-18 structure.** Leave separated concerns, capability
  interfaces that not every implementation supports, and
  dependency-injection seams alone. A capability every implementation
  supports may be folded in.
- **The published package's API.** Anything `packages/gazetta/package.json`
  exports (and what those entry points export) may be used by sites built
  on it, so a missing caller in this repo proves nothing. Leave it alone.
- **Anything that changes behaviour.** That belongs to `tdd-first`; if it
  doesn't fit there either, the answer is STUCK.

## Why there is no failing test

A refactor that keeps behaviour has no defect to test-drive, and a test
written only to prove the refactor happened is the proof-of-work test
team-preferences rule 41 says to prune. As with `mechanical-cleanup`,
the safety net is the existing tests passing (S1), and Agent B treats
any behaviour change as CRITICAL.

## Simplify contract

1. **Single commit.** Subject: `refactor(<area>): <what was simplified>`.
2. **No behaviour change.** No return value, error, side effect, log
   output, export of the published package, or test assertion may
   change.
3. **No new tests.** Edit an existing test only where it named the code
   you removed (an import path, a wrapper it called), and keep what it
   asserts.
4. **One refactor.** Do only what the candidate names; no drive-by edits.

## Process

### 1. Read CANDIDATE_JSON and LESSONS_LEARNED

Open the code the candidate names and confirm its premise.

### 2. Check the exclusions (hard gate)

- Is any symbol you would remove or change exported by the published
  package? Check `packages/gazetta/package.json` `"exports"` and what
  those entry points export. If yes: `RESULT: STUCK`.
- Is it a separated concern, a capability interface some implementation
  lacks, or a dependency-injection seam (team rule 18)? If yes:
  `RESULT: STUCK`.

Record each answer as a `> Decision:` note.

### 3. Count callers

For an option, parameter, interface or wrapper you remove or inline,
search for its callers; for an extraction, search for the duplicate
copies and say whether they must stay in step (permission checks,
validation, path or name parsing). Search the whole repository and
record the command and its result as a `> Decision:` note:

```bash
git grep -n -w '<symbol>' -- . ':!node_modules'
```

The count must match the candidate's claim (one caller or none; for an
extraction, 3+ copies, or 2 copies of logic that must stay in step). If
it doesn't, `RESULT: STUCK`.

### 4. Make the change

Keep the code's observable behaviour byte for byte. Update the callers
you found in step 3.

### 5. Run the tests

Run the tests of the package the code belongs to, and of any package
that imports it, plus the type-check:

```bash
npm test -w <workspace>
npm run build
```

All must pass. Any failure means the change was not behaviour-preserving:
undo it and emit `RESULT: STUCK`.

### 6. Commit

```bash
git add -A
git commit -m "refactor(<area>): <what was simplified>"
```

## Simplify stuck conditions

In addition to the shared stop conditions in `agent-a.md`:

- **Excluded**: the code is exported by the published package, or is
  rule-18 structure.
- **The caller count doesn't match** the candidate's claim.
- **The tests or the build fail** after the change.
- **Behaviour would change**: recommend filing it as a `tdd-first`
  candidate.

## RESULT format

On success:

```
RESULT: PUSHED
Branch: improve/<candidate-id>
Commit: <subject>
References: <the grep commands run and the caller counts>
```

On stuck:

```
RESULT: STUCK
Reason: <one paragraph: which check failed and what the maintainer
should do instead>
```

## Reviewer expectations (Agent B's view)

The orchestrator tells Agent B the diff came from this recipe. Agent B
reviews as normal, and emits a CRITICAL finding for any change to
observable behaviour, any removed or changed export of the published
package, and any inlined rule-18 structure. A CRITICAL finding rejects
the attempt.
