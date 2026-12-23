import type { AdminCache } from './types.js'

/**
 * Build a value and cache it under `key`, unless the key was invalidated
 * while the value was being built: it may then predate the write that
 * cleared the key, and nothing would clear it again. The caller still
 * gets the value; the next read builds a new one.
 */
export async function buildAndCache<T>(cache: AdminCache, key: string, build: () => Promise<T>): Promise<T> {
  let invalidated = false
  const unsubscribe = cache.subscribe(event => {
    if (key.startsWith(event.prefix)) invalidated = true
  })
  try {
    const value = await build()
    if (!invalidated) await cache.set(key, value)
    return value
  } finally {
    unsubscribe()
  }
}
