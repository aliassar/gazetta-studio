import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useEditorPersistenceStore } from '../src/client/stores/editorPersistence.js'
import { useToastStore } from '../src/client/stores/toast.js'

/** What `fetch` rejects with, by browser, when it can't reach the server. */
const FETCH_FAILURES = [
  ['Chromium', 'Failed to fetch'],
  ['Firefox', 'NetworkError when attempting to fetch resource.'],
  ['Safari', 'Load failed'],
] as const

describe('toast.showError', () => {
  beforeEach(() => setActivePinia(createPinia()))

  function shown(err: unknown): string | undefined {
    const toast = useToastStore()
    toast.showError(err, 'Failed to save')
    return toast.current?.message
  }

  it.each(FETCH_FAILURES)("says 'Cannot connect to server' when a request fails in %s (#2071)", (_, message) => {
    expect(shown(new TypeError(message))).toBe('Cannot connect to server')
  })

  it.each(FETCH_FAILURES)('says so for a save that fails in %s (#2071)', async (_, message) => {
    const target = { save: () => Promise.reject(new TypeError(message)) }
    const result = await useEditorPersistenceStore().save({ target: target as never, content: {} }, [])
    expect(shown(new Error(result.error))).toBe('Cannot connect to server')
  })

  it.each([
    ['a TypeError from our own code', new TypeError("Cannot read properties of undefined (reading 'name')")],
    ['an aborted request', Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })],
    ['a server message that only contains the words', new Error('Hook "crm": Failed to fetch the contact list')],
  ])('leaves %s as it is', (_, err) => {
    expect(shown(err)).toBe(err.message)
  })
})
