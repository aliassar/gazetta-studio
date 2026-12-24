/**
 * #1387: after a save whose response was lost, the admin GETs the
 * manifest and compares it with what it sent. The comparison must look
 * only at the fields the write carried, and ignore the component ids the
 * server adds on save; otherwise the author's own save reads as "Was
 * edited by someone else".
 */
import { describe, expect, it } from 'vitest'
import { manifestsEquivalent } from '../src/client/utils/manifestEquivalence.js'

const serverManifest = {
  name: 'home',
  route: '/',
  template: 'page-default',
  metadata: { title: 'Home' },
  content: {},
  components: [
    '@header',
    {
      id: 'WDv525y5lRcAV2CRAQ_Ba',
      name: 'hero',
      template: 'hero',
      content: { title: 'Hi' },
      components: [{ id: 'child-1', name: 'cta', template: 'button', content: {} }],
    },
  ],
  dir: 'pages/home',
}

describe('manifestsEquivalent', () => {
  it('a structural pending copy equals a full server manifest with ids', () => {
    const pending = {
      components: [
        '@header',
        {
          name: 'hero',
          template: 'hero',
          content: { title: 'Hi' },
          components: [{ name: 'cta', template: 'button', content: {} }],
        },
      ],
    }
    expect(manifestsEquivalent(serverManifest, pending)).toBe(true)
  })

  it('a metadata-only pending copy equals the server manifest when the metadata matches', () => {
    expect(manifestsEquivalent(serverManifest, { metadata: { title: 'Home' } })).toBe(true)
  })

  it('a metadata-only pending copy differs when the metadata differs', () => {
    expect(manifestsEquivalent(serverManifest, { metadata: { title: 'Other' } })).toBe(false)
  })

  it('a structural pending copy differs when the order differs', () => {
    const pending = {
      components: [{ name: 'hero', template: 'hero', content: { title: 'Hi' }, components: [] }, '@header'],
    }
    expect(manifestsEquivalent(serverManifest, pending)).toBe(false)
  })

  it('a content pending copy differs when a component field differs', () => {
    const pending = {
      template: 'page-default',
      content: {},
      components: ['@header', { name: 'hero', template: 'hero', content: { title: 'Changed' } }],
    }
    expect(manifestsEquivalent(serverManifest, pending)).toBe(false)
  })

  it('ignores component ids on either side', () => {
    const withOtherId = JSON.parse(JSON.stringify(serverManifest))
    withOtherId.components[1].id = 'someone-else'
    expect(manifestsEquivalent(serverManifest, { components: withOtherId.components })).toBe(true)
  })
})
