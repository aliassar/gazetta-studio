/**
 * #1368: a custom role named after a built-in role silently replaced
 * it, and a roleMapping entry or defaultRole naming a role nobody
 * declared booted, then answered 401 for the wrong reason. Both now
 * stop boot with a message naming the role.
 */
import { describe, expect, it } from 'vitest'
import { buildAuthProvider, resolveAuthProviderFromManifest } from '../src/auth/factory.js'
import { AuthConfigurationError } from '../src/auth/errors.js'

describe('custom roles can’t take a built-in role name (#1368)', () => {
  it.each(['admin', 'editor', 'viewer'])('roles: { %s } stops boot naming the role', name => {
    const config = { trust: 'none', roles: { [name]: { capabilities: ['*'] } } } as const
    expect(() => buildAuthProvider(config)).toThrow(AuthConfigurationError)
    expect(() => buildAuthProvider(config)).toThrow(`"${name}"`)
  })

  it('the shared manifest resolution path runs the same check', () => {
    expect(() =>
      resolveAuthProviderFromManifest({
        trust: 'forwarded-user',
        trustedProxies: ['10.0.0.5'],
        roles: { viewer: { capabilities: ['*'] } },
      }),
    ).toThrow(/"viewer"/)
  })
})

describe('roles named in roleMapping and defaultRole must exist (#1368)', () => {
  it('a map entry naming an undeclared role stops boot naming it', () => {
    expect(() =>
      buildAuthProvider({
        trust: 'forwarded-user',
        trustedProxies: ['10.0.0.5'],
        roleMapping: { claim: 'groups', map: { writers: 'writer' } },
      }),
    ).toThrow(/"writer"/)
  })

  it('a defaultRole naming an undeclared role stops boot naming it', () => {
    expect(() =>
      buildAuthProvider({
        trust: 'cloudflare-access',
        teamDomain: 'acme',
        audience: 'aud',
        roleMapping: { claim: 'groups', map: { admins: 'admin' }, defaultRole: 'reader' },
      }),
    ).toThrow(/"reader"/)
  })

  it('an empty defaultRole stops boot instead of refusing every unmatched user later', () => {
    expect(() =>
      buildAuthProvider({
        trust: 'forwarded-user',
        trustedProxies: ['10.0.0.5'],
        roleMapping: { claim: 'groups', map: { admins: 'admin' }, defaultRole: '' },
      }),
    ).toThrow(AuthConfigurationError)
  })

  it("tailscale's defaultRole naming an undeclared role stops boot", () => {
    expect(() => buildAuthProvider({ trust: 'tailscale', defaultRole: 'reader' })).toThrow(AuthConfigurationError)
  })

  it('built-in and declared custom role names, and defaultRole: null, still boot', () => {
    expect(() =>
      buildAuthProvider({
        trust: 'forwarded-user',
        trustedProxies: ['10.0.0.5'],
        roles: { translator: { capabilities: ['read:pages'] } },
        roleMapping: { claim: 'groups', map: { admins: 'admin', tr: 'translator' }, defaultRole: null },
      }),
    ).not.toThrow()
    expect(() =>
      buildAuthProvider({
        trust: 'tailscale',
        defaultRole: 'translator',
        roles: { translator: { capabilities: ['read:pages'] } },
      }),
    ).not.toThrow()
  })
})
