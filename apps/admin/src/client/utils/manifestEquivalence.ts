const SAVE_FIELDS = ['template', 'content', 'components', 'metadata', 'route'] as const

/**
 * Whether the server's manifest already holds what a write sent. `sent` is
 * the write's request body, and only the fields it carries are compared: a
 * content write sends `content`, a structural write `components`, a
 * metadata write `metadata`. Component `id`s are ignored, since the server
 * assigns them on save.
 */
export function manifestsEquivalent(current: Record<string, unknown>, sent: Record<string, unknown>): boolean {
  for (const field of SAVE_FIELDS) {
    if (!(field in sent)) continue
    if (canonical(current[field], field) !== canonical(sent[field], field)) return false
  }
  return true
}

function canonical(value: unknown, field: string): string | undefined {
  const v = field === 'components' && Array.isArray(value) ? withoutIds(value) : value
  return JSON.stringify(v, sortedKeyReplacer)
}

function withoutIds(components: unknown[]): unknown[] {
  return components.map(c => {
    if (!c || typeof c !== 'object') return c
    const { id: _id, ...rest } = c as Record<string, unknown>
    if (Array.isArray(rest.components)) rest.components = withoutIds(rest.components)
    return rest
  })
}

function sortedKeyReplacer(_key: string, value: unknown): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = (value as Record<string, unknown>)[k]
    }
    return out
  }
  return value
}
