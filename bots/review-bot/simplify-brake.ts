/**
 * The churn brake for the `simplify` recipe (design-code-review.md S4).
 *
 * Review-bot counts its last 10 simplify PRs closed or merged in the last
 * 60 days; while more were closed than merged, it proposes no simplify
 * candidate. The window lets the brake release as old closed PRs age out.
 * It also proposes none while a simplify PR is still open.
 *
 * Simplify PRs carry the `<!-- review-bot: recipe=simplify -->` marker in
 * their body, written when the PR is opened.
 */
import { defaultRun, type RunCmd } from './phase0-collect.js'

const WINDOW_DAYS = 60
const LAST_N = 10

export interface SimplifyPR {
  state: 'OPEN' | 'CLOSED' | 'MERGED'
  /** When it was closed or merged; null while open. */
  closedAt: string | null
}

export type BrakeState = { braked: false } | { braked: true; reason: string }

/** Whether the brake is on, from the bot's simplify PRs. Pure. */
export function simplifyBrake(prs: readonly SimplifyPR[], now: number): BrakeState {
  if (prs.some(pr => pr.state === 'OPEN')) return { braked: true, reason: 'a simplify PR is still open' }
  const since = now - WINDOW_DAYS * 86_400_000
  const recent = prs
    .filter(pr => pr.closedAt && new Date(pr.closedAt).getTime() >= since)
    .sort((a, b) => new Date(b.closedAt!).getTime() - new Date(a.closedAt!).getTime())
    .slice(0, LAST_N)
  const merged = recent.filter(pr => pr.state === 'MERGED').length
  const closed = recent.length - merged
  if (closed > merged) {
    return { braked: true, reason: `${closed} of the last ${recent.length} simplify PRs were closed unmerged` }
  }
  return { braked: false }
}

/** The bot's simplify PRs, from `gh pr list`; null when the query fails, which keeps the brake on. */
export async function collectSimplifyPRs(opts: { run?: RunCmd } = {}): Promise<SimplifyPR[] | null> {
  const run = opts.run ?? defaultRun
  try {
    const out = await run('gh', [
      'pr',
      'list',
      '--state',
      'all',
      '--search',
      // Only the bot's own PRs: a contributor's PR with the marker must not hold the brake.
      '"review-bot: recipe=simplify" in:body head:improve/ author:app/github-actions',
      '--limit',
      '100',
      '--json',
      'state,closedAt',
    ])
    return JSON.parse(out) as SimplifyPR[]
  } catch {
    return null
  }
}
