import { describe, expect, it } from 'vitest'
import { collectSimplifyPRs, type SimplifyPR, simplifyBrake } from '../simplify-brake.js'

const now = Date.parse('2026-12-08T00:00:00Z')
const daysAgo = (d: number) => new Date(now - d * 86_400_000).toISOString()
const merged = (d: number): SimplifyPR => ({ state: 'MERGED', closedAt: daysAgo(d) })
const closed = (d: number): SimplifyPR => ({ state: 'CLOSED', closedAt: daysAgo(d) })

describe('simplifyBrake (design-code-review.md S4)', () => {
  it('is off with no simplify PRs', () => {
    expect(simplifyBrake([], now).braked).toBe(false)
  })

  it('is on while more recent PRs were closed than merged', () => {
    expect(simplifyBrake([closed(1), closed(2), merged(3)], now).braked).toBe(true)
  })

  it('is off when merged PRs equal or outnumber closed ones', () => {
    expect(simplifyBrake([closed(1), merged(2)], now).braked).toBe(false)
  })

  it('releases as closed PRs age out of the 60-day window', () => {
    expect(simplifyBrake([closed(61), closed(70), merged(5)], now).braked).toBe(false)
  })

  it('counts only the last 10 in the window', () => {
    const prs = [
      ...Array.from({ length: 10 }, (_, i) => merged(i + 1)),
      ...Array.from({ length: 12 }, (_, i) => closed(i + 20)),
    ]
    expect(simplifyBrake(prs, now).braked).toBe(false)
  })

  it('is on while a simplify PR is still open', () => {
    const state = simplifyBrake([{ state: 'OPEN', closedAt: null }, merged(2), merged(3)], now)
    expect(state).toEqual({ braked: true, reason: 'a simplify PR is still open' })
  })
})

describe('collectSimplifyPRs', () => {
  it('searches PR bodies for the recipe marker', async () => {
    const calls: string[][] = []
    const prs = await collectSimplifyPRs({
      run: async (_cmd, args) => {
        calls.push([...args])
        return JSON.stringify([{ state: 'MERGED', closedAt: daysAgo(1) }])
      },
    })
    expect(prs).toEqual([{ state: 'MERGED', closedAt: daysAgo(1) }])
    expect(calls[0]).toContain('"review-bot: recipe=simplify" in:body head:improve/ author:app/github-actions')
  })

  it('returns null when the query fails, so the brake stays on', async () => {
    const prs = await collectSimplifyPRs({
      run: async () => {
        throw new Error('gh failed')
      },
    })
    expect(prs).toBeNull()
  })
})
