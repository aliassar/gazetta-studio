/**
 * Zod schemas for site.config.ts and gazetta.config.ts validation.
 *
 * Per design-config.md and ADR-0005: TS types catch shape errors at
 * edit time; Zod catches env-var-driven errors and shape errors not
 * expressible in TS at load time. Defense in depth.
 *
 * Validation philosophy: enforce the load-bearing structural fields
 * (name, targets, dimensions). Pass-through for nested fields that
 * have their own validation downstream (e.g., target storage configs
 * are validated by their respective providers; AI configs by the alt
 * adapter factory).
 *
 * This keeps the schema small and forward-compatible — adding a new
 * field anywhere in the config tree doesn't require updating this
 * schema.
 */

import { z } from 'zod'

const ADMIN_CACHE_METHODS = ['get', 'set', 'invalidate', 'invalidatePrefix', 'subscribe'] as const

/** An AdminCache instance; its internals are the provider's business. */
const adminCacheSchema = z.custom<unknown>(
  value =>
    typeof value === 'object' &&
    value !== null &&
    ADMIN_CACHE_METHODS.every(method => typeof (value as Record<string, unknown>)[method] === 'function'),
  {
    message:
      'expected an admin cache such as memoryCache(). For CDN cache headers, set cache: { browser, edge } on a target or page instead.',
  },
)

/**
 * Locale code per BCP 47 — accepts `en`, `en-gb`, `pt-br`, etc.
 * Permissive; downstream resolves the canonical form.
 */
const LocaleCodeSchema = z.string().regex(/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/, {
  message: 'Locale code must be BCP 47 (e.g., "en", "en-gb", "pt-br")',
})

/**
 * Theme name — lowercase ASCII; must NOT collide with a BCP 47 locale code
 * (locked invariant per design-media.md). Validation here checks the
 * lowercase-ASCII rule; the full locale-collision check runs at
 * `resolveSiteThemes` time when the config + locales are joined.
 */
const ThemeNameSchema = z.string().regex(/^[a-z][a-z0-9-]*$/, {
  message: 'Theme name must be lowercase ASCII letters/digits/hyphens',
})

/**
 * Review workflow configuration block (`reviewWorkflow:` at site or target level).
 *
 * Per `design-review-workflow.md` "Configuration": four narrow fields capturing
 * the content review state machine's policy (NOT the publish-approval gate —
 * that's `requiresPublishApproval` + `requiredPublishApprovers` at target level).
 *
 * Defaults match the design doc's archetype A (solo): off when absent. When the
 * block is present without explicit values, the field defaults compose into a
 * permissive 1-approver self-approval-allowed configuration suited to small teams.
 *
 * Locked invariants enforced here:
 *   - `requiredApprovers` is positive integer (zero is structurally meaningless;
 *     `enabled: false` is the way to disable review).
 *   - `invalidateOnSave` is closed enum (`'content-diff' | 'always'`); future
 *     modes ('never', custom-validators) extend additively.
 *
 * Exported separately so downstream consumers (validators, route handlers,
 * tests) can parse against it without going through the full SiteConfigSchema.
 */
export const reviewWorkflowSchema = z
  .object({
    /** Off by default; site/target opts in by setting true. */
    enabled: z.boolean().default(false),
    /** Number of approvals required before content can be marked approved. */
    requiredApprovers: z.number().int().positive().default(1),
    /** Whether the submitter can be one of the approvers. */
    allowSelfApproval: z.boolean().default(true),
    /** What kinds of save invalidate a prior approval back to draft. */
    invalidateOnSave: z.enum(['content-diff', 'always']).default('content-diff'),
  })
  .strict()

/**
 * Per-site config — `sites/{name}/site.config.ts` (or `site.config.ts`
 * at project root for flat layouts).
 *
 * Required for any site to exist. Carries per-site concerns: targets,
 * dimensions (themes/locales), auth, plugins, hooks, audit, SEO defaults.
 */
export const SiteConfigSchema = z
  .object({
    name: z.string().min(1, 'Site name is required'),
    version: z.string().optional(),
    locales: z
      .object({
        supported: z.array(LocaleCodeSchema).min(1),
        default: LocaleCodeSchema.optional(),
        fallbacks: z.record(z.string(), LocaleCodeSchema).optional(),
        defaultPrefix: z.boolean().optional(),
        detection: z.boolean().optional(),
      })
      .optional(),
    themes: z
      .object({
        supported: z.array(ThemeNameSchema).min(1),
        default: ThemeNameSchema.optional(),
      })
      .optional(),
    defaultOgImage: z.string().optional(),
    /**
     * AI cross-task block. Validated downstream by the alt adapter
     * factory; here we only check it's an object when present.
     */
    ai: z.record(z.string(), z.unknown()).optional(),
    altText: z.record(z.string(), z.unknown()).optional(),
    /**
     * Site-level review workflow defaults. Per-target blocks under
     * `targets.{name}.reviewWorkflow` override wholesale when present;
     * absent target blocks inherit this value via `resolveReviewWorkflow`.
     *
     * Strict-parsed via `reviewWorkflowSchema`; bad shapes fail at site-config
     * load with field-path errors. Targets aren't strict-parsed here (the
     * `targets:` field is loose-typed to keep SiteConfigSchema stable across
     * foundation additions); per-target review-workflow values are caught at
     * TS edit time via `TargetConfig` interface typing.
     */
    reviewWorkflow: reviewWorkflowSchema.optional(),
    systemPages: z.array(z.string()).optional(),
    /**
     * Per-target configurations. Keys are target names; values are
     * TargetConfig shapes validated downstream by storage providers,
     * transform adapters, etc.
     */
    targets: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
    /**
     * AdminCache instance (Path X — operator constructs via factory call,
     * e.g., `cache: memoryCache({...})`). Checked for the AdminCache
     * methods only: the same key means CDN headers at target level.
     */
    cache: adminCacheSchema.optional(),
    /**
     * Reserved for future foundations (auth, hooks, audit, notifications).
     * Each block is validated by its own factory at load time per the
     * Universal Provider Requirements.
     *
     * Extension surfaces per ADR-0009:
     *   - `hooks` is `HookContribution[]` — array of factory-call results
     *     (e.g., `[autoSlugify(), cdnPurge({...})]`). Runtime treats
     *     `Array.isArray(hooks)`; schema accepts opaque array.
     *   - Future `validators` + `routes` follow the same contribution-array
     *     shape when they ship.
     *
     * The `plugins` field was retired per ADR-0009 — no `Plugin` runtime
     * contract; operators import per-surface factories.
     */
    admin: z
      .object({
        auth: z.record(z.string(), z.unknown()).optional(),
        hooks: z.array(z.unknown()).optional(),
        audit: z.record(z.string(), z.unknown()).optional(),
        notifications: z.record(z.string(), z.unknown()).optional(),
        offline: z.record(z.string(), z.unknown()).optional(),
      })
      .optional(),
  })
  .strict()
  .superRefine((config, ctx) => {
    for (const [name, target] of Object.entries(config.targets ?? {})) {
      const transforms = target.transforms as { name?: unknown } | undefined
      const siteUrl = typeof target.siteUrl === 'string' ? target.siteUrl : ''
      if (transforms?.name === 'cloudflare' && !/^https?:\/\/[^/]/.test(siteUrl)) {
        ctx.addIssue({
          code: 'custom',
          path: ['targets', name, 'siteUrl'],
          message:
            `\`${name}\` uses the Cloudflare transform adapter, which needs \`siteUrl\` as an absolute ` +
            `http(s) URL: the origin Cloudflare fetches asset bytes from.`,
        })
      }
    }
  })

/**
 * Project-level Gazetta config — `gazetta.config.ts` at project root.
 *
 * Optional; absent means use built-in defaults.
 */
export const GazettaConfigSchema = z
  .object({
    logLevel: z.enum(['trace', 'debug', 'info', 'warn', 'error']).optional(),
    telemetry: z.boolean().optional(),
    dev: z
      .object({
        port: z.number().int().min(1).max(65535).optional(),
        hostname: z.string().optional(),
      })
      .optional(),
    /**
     * Defaults that sites inherit unless they override. Object fields
     * merge per-field; arrays (plugins, hooks) do NOT inherit (locked
     * per design-config.md "Defaults flow").
     *
     * `defaults.cache` is a constructed AdminCache instance (Path X —
     * `defaults: { cache: memoryCache({...}) }`). Per the single-Site-
     * per-process invariant in `CONTEXT.md`, each process re-evaluates
     * `gazetta.config.ts` and gets a fresh instance; no per-Site
     * reconstruction needed. Zod accepts the opaque instance.
     */
    defaults: z
      .object({
        cache: adminCacheSchema.optional(),
        audit: z.record(z.string(), z.unknown()).optional(),
      })
      .optional(),
    /**
     * Cross-task AI defaults (gazetta-level rung). Inherited by sites
     * that don't override per the three-rung chain (gazetta → site →
     * target). `provider` is a constructed AIProvider instance (factory
     * call); `model` is a data literal. Schema accepts the opaque
     * provider via `z.unknown()`.
     */
    ai: z
      .object({
        provider: z.unknown().optional(),
        model: z.string().optional(),
      })
      .optional(),
    /**
     * Per-task AI defaults at gazetta level (`altText:` for the alt-text
     * task; future `translation:` etc.). Carry data literals only;
     * provider lives on the cross-task `ai:` block above.
     */
    altText: z
      .object({
        systemPrompt: z.string().optional(),
        maxTokens: z.number().int().positive().optional(),
      })
      .optional(),
    mcp: z
      .object({
        enabled: z.boolean().optional(),
        port: z.number().int().min(1).max(65535).optional(),
      })
      .optional(),
  })
  .strict()
