/**
 * `AuthIdentityProvider` factory — constructs the right provider
 * from the typed `admin.auth` block in `site.config.ts`.
 *
 * # Why a factory and not direct provider exports
 *
 * Operators write `admin.auth: { trust: 'cloudflare-access', teamDomain: 'acme' }`
 * in `site.config.ts`. The admin-api boot code receives this config
 * (typed as `AuthConfig`) and needs to dispatch to the right provider
 * factory. Centralizing the dispatch here keeps the built-in
 * trust-mode set closed (per `design-auth-rbac.md` Q1) while
 * leaving the operator-config field type open to any
 * `AuthIdentityProvider` instance — including those returned by
 * plugin-supplied factories.
 *
 * # Plugin promotion path
 *
 * Per ADR-0009 + `design-plugins.md`: external trust modes ship as
 * npm packages exporting a factory function returning
 * `AuthIdentityProvider`. The operator imports the factory and
 * assigns its result to `admin.auth` directly (Pattern A factory-
 * call-at-field). No runtime register method; no central registry
 * for plugin-contributed providers — the type system accepts any
 * conforming instance.
 *
 * # SOLID lenses
 *
 *   - SRP: dispatch only. Doesn't read from disk, doesn't construct
 *     middleware. Pure function over (config) → AuthIdentityProvider.
 *   - OCP: adding a trust mode is one new case in the switch + one
 *     import. Existing cases unchanged.
 *   - DIP: callers depend on AuthIdentityProvider, not on which
 *     trust mode the operator picked.
 */
import type { AuthIdentityProvider } from './provider.js'
import { AuthConfigSchema, type AuthConfig } from './config.js'
import { AuthConfigurationError } from './errors.js'
import { builtInRoleNameIssues, unknownCapabilityIssues } from './role-resolver.js'
import { BUILT_IN_ROLES } from './types.js'
import { noneAuthProvider } from './providers/none.js'
import { createForwardedUserAuthProvider } from './providers/forwarded-user.js'
import { createCloudflareAccessAuthProvider } from './providers/cloudflare-access.js'
import { createAzureEasyAuthProvider } from './providers/azure-easy-auth.js'
import { createAwsCognitoAuthProvider } from './providers/aws-cognito.js'
import { createTailscaleAuthProvider } from './providers/tailscale.js'

/**
 * Flatten the `roles` block ({ name: { capabilities } }) onto the
 * `name → capabilities` map the role resolver consumes. Returns
 * undefined when no custom roles are declared.
 */
function flattenRoles(
  roles: Record<string, { capabilities: ReadonlyArray<string> }> | undefined,
): Readonly<Record<string, ReadonlyArray<string>>> | undefined {
  if (!roles) return undefined
  return Object.fromEntries(Object.entries(roles).map(([name, def]) => [name, def.capabilities]))
}

/**
 * Boot-time check for unknown custom-role capabilities (#1394).
 * Reserved-prefix capabilities must come from the built-in
 * vocabulary; a typo such as `read:pagez` previously booted without
 * a message. Now flagged once at boot: a warning naming the role and
 * capability by default, an `AuthConfigurationError` with the same
 * message under `admin.auth.strict: true`.
 */
function checkUnknownCapabilities(config: AuthConfig): void {
  const customRoles = flattenRoles(config.roles)
  if (!customRoles) return
  const issues = unknownCapabilityIssues(customRoles)
  if (issues.length === 0) return
  const message = issues.join(' ')
  if (config.strict) throw new AuthConfigurationError(message)
  // The CLI resolves the provider twice per boot (validation SSE gate
  // + createAdminApp), so dedupe by message: each distinct unknown-
  // capability issue warns once per process, like Node deprecation
  // warnings. The strict throw above is not deduped on purpose: a
  // strict config must fail every construction.
  const fresh = issues.filter(issue => !warnedUnknownCapabilities.has(issue))
  for (const issue of fresh) warnedUnknownCapabilities.add(issue)
  if (fresh.length > 0) console.warn(`[gazetta] ${fresh.join(' ')}`)
}

const warnedUnknownCapabilities = new Set<string>()

/**
 * Boot-time role-name checks (#1368), always fatal: a custom role
 * named after a built-in role would replace it, and a role named in
 * `roleMapping` that nobody declared would only surface later as a
 * misleading 401. `tailscale` checks its own `defaultRole`.
 */
function checkRoleNames(config: AuthConfig): void {
  const customRoles = flattenRoles(config.roles) ?? {}
  const issues = builtInRoleNameIssues(customRoles)
  if ('roleMapping' in config && config.roleMapping) {
    const { map, defaultRole } = config.roleMapping
    const named = new Set(Object.values(map))
    if (defaultRole != null) named.add(defaultRole)
    for (const role of named) {
      if (!Object.hasOwn(BUILT_IN_ROLES, role) && !Object.hasOwn(customRoles, role)) {
        issues.push(
          `admin.auth.roleMapping names role "${role}", which isn't a built-in role (admin, editor, viewer) or one declared in admin.auth.roles.`,
        )
      }
    }
  }
  if (issues.length > 0) throw new AuthConfigurationError(issues.join(' '))
}

/**
 * Build the configured `AuthIdentityProvider`. Returns the
 * `none`-mode provider when `config` is undefined (the default
 * when `site.config.ts` has no `admin.auth` block).
 */
export function buildAuthProvider(config: AuthConfig | undefined): AuthIdentityProvider {
  if (!config) return noneAuthProvider
  checkRoleNames(config)
  checkUnknownCapabilities(config)

  switch (config.trust) {
    case 'none':
      return noneAuthProvider
    case 'forwarded-user':
      return createForwardedUserAuthProvider({
        trustedProxies: config.trustedProxies,
        allowAnyOrigin: config.allowAnyOrigin,
        roleMapping: config.roleMapping,
        customRoles: flattenRoles(config.roles),
      })
    case 'cloudflare-access':
      return createCloudflareAccessAuthProvider({
        teamDomain: config.teamDomain,
        audience: config.audience,
        roleMapping: config.roleMapping,
        customRoles: flattenRoles(config.roles),
      })
    case 'azure-easy-auth':
      return createAzureEasyAuthProvider({
        cliClientId: config.cliClientId,
        roleMapping: config.roleMapping,
        customRoles: flattenRoles(config.roles),
      })
    case 'aws-cognito':
      return createAwsCognitoAuthProvider({
        region: config.region,
        albArn: config.albArn,
        audience: config.audience,
        roleMapping: config.roleMapping,
        customRoles: flattenRoles(config.roles),
      })
    case 'tailscale':
      return createTailscaleAuthProvider({
        defaultRole: config.defaultRole,
        customRoles: flattenRoles(config.roles),
      })
    default: {
      // Exhaustive check — the discriminated union should make
      // this unreachable, but defense-in-depth against an operator
      // bypassing the schema (e.g., constructing the manifest
      // programmatically).
      const exhaustiveCheck: never = config
      throw new AuthConfigurationError(`Unknown trust mode in admin.auth: ${JSON.stringify(exhaustiveCheck)}`)
    }
  }
}

/**
 * Strict-parse the operator's `admin.auth` block (loose-record in the
 * SiteManifest schema) and dispatch to `buildAuthProvider`. Centralizes
 * the parse-and-dispatch logic so admin-api boot and CLI-side mounts
 * (e.g., `mountValidationSse`'s gate) share one resolution path —
 * preventing the same SSE route from being gated against a different
 * `AuthIdentityProvider` than the rest of `/api/*`.
 *
 * Returns the `none`-mode provider when the raw block is absent.
 * Throws `AuthConfigurationError` on malformed config (matches the
 * fail-loud-at-boot posture from `design-auth-rbac.md`).
 */
export function resolveAuthProviderFromManifest(rawAuthBlock: unknown): AuthIdentityProvider {
  if (rawAuthBlock === undefined) return buildAuthProvider(undefined)
  const parsed = AuthConfigSchema.safeParse(rawAuthBlock)
  if (!parsed.success) {
    throw new AuthConfigurationError(
      `Invalid admin.auth block in site.config.ts: ${parsed.error.issues
        .map(i => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`,
    )
  }
  return buildAuthProvider(parsed.data)
}

/**
 * The custom roles in a raw `admin.auth` block, flattened to name →
 * capabilities, for expanding a Gazetta token's role
 * (design-agent-access.md Q12). Undefined when none are declared or the
 * block is absent; a malformed block has already failed
 * `resolveAuthProviderFromManifest` at boot.
 */
export function customRolesFromManifest(rawAuthBlock: unknown): Record<string, ReadonlyArray<string>> | undefined {
  if (rawAuthBlock === undefined) return undefined
  const parsed = AuthConfigSchema.safeParse(rawAuthBlock)
  return parsed.success ? flattenRoles(parsed.data.roles) : undefined
}

/** The configured elevation window in minutes (Q17), 15 when unset. */
export function elevationMinutesFromManifest(rawAuthBlock: unknown): number {
  if (rawAuthBlock === undefined) return DEFAULT_ELEVATION_MINUTES
  const parsed = AuthConfigSchema.safeParse(rawAuthBlock)
  return (parsed.success ? parsed.data.elevationMinutes : undefined) ?? DEFAULT_ELEVATION_MINUTES
}

export const DEFAULT_ELEVATION_MINUTES = 15
