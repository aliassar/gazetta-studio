/**
 * #1351: templates get an exported escaping helper, and the starter's
 * asset-hero and the docs/template-assets.md samples escape `url` and `alt`.
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import * as gazetta from '../src/index.js'
import { loadTemplate } from '../src/template-loader.js'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../../..')

describe('escapeHtml (#1351)', () => {
  it('is exported from gazetta and escapes the five HTML characters', () => {
    const { escapeHtml } = gazetta as unknown as { escapeHtml?: (text: string) => string }
    expect(typeof escapeHtml).toBe('function')
    expect(escapeHtml!(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;')
    expect(escapeHtml!('Sunset over the bay')).toBe('Sunset over the bay')
  })
})

describe('starter asset-hero escapes attributes (#1351)', () => {
  it('renders an alt containing a quote as &quot;', async () => {
    const tpl = await loadTemplate(undefined, resolve(repo, 'examples/starter/templates'), 'asset-hero')
    const out = await tpl.render({
      content: {
        headline: 'Hi',
        image: { url: '/assets/a"b.jpg', alt: 'say "hi"', srcset: null, width: null, height: null },
      },
    })
    const markup = String(out.html)
    expect(markup).toContain('src="/assets/a&quot;b.jpg"')
    expect(markup).toContain('alt="say &quot;hi&quot;"')
  })
})

describe('docs/template-assets.md samples escape attributes (#1351)', () => {
  const doc = readFileSync(resolve(repo, 'docs/template-assets.md'), 'utf-8')
  it('builds every sample that interpolates url or alt with the html tag', () => {
    const blocks = [...doc.matchAll(/```tsx?\n([\s\S]*?)```/g)].map(m => m[1])
    const withAttrs = blocks.filter(code => /\$\{content\.hero\.(url|alt)\}/.test(code))
    expect(withAttrs.length).toBeGreaterThan(0)
    for (const code of withAttrs) expect(code, code).toMatch(/html`/)
  })
})
