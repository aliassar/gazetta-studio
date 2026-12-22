/**
 * A hook that cancels a save, publish or upload answers 409
 * `HOOK_CANCELLED` with the hook's name and reason (#1379). The admin
 * shows the error's message (save toast, publish panel, upload row), so
 * the message must carry both.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../src/client/api/client.js'
import { uploadAsset } from '../src/client/api/assets.js'

afterEach(() => vi.restoreAllMocks())

function hookCancelled(extra: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      type: 'about:blank',
      title: 'Conflict',
      status: 409,
      code: 'HOOK_CANCELLED',
      hook: 'spell-check',
      reason: 'Title contains a banned word',
      ...extra,
    }),
    { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
  )
}

const EXPECTED = 'The "spell-check" hook stopped this: Title contains a banned word'

describe('HOOK_CANCELLED shows the hook and its reason', () => {
  it('on a page save', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => hookCancelled())
    await expect(api.updatePage('home', { content: {} })).rejects.toThrow(EXPECTED)
  })

  it('on a fragment save', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => hookCancelled())
    await expect(api.updateFragment('header', { content: {} })).rejects.toThrow(EXPECTED)
  })

  it('on a publish stream, even when detail repeats the reason', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      hookCancelled({ detail: 'Title contains a banned word' }),
    )
    await expect(api.publishStream(['pages/home'], ['staging'], () => {})).rejects.toThrow(EXPECTED)
  })

  it('on an upload', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => hookCancelled())
    const file = new File([new Uint8Array([1])], 'hero.png', { type: 'image/png' })
    await expect(uploadAsset(file, 'hero', null)).rejects.toThrow(EXPECTED)
  })
})
