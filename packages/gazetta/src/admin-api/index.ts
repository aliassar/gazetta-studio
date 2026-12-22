import type { Hono } from 'hono'
import { OpenAPIHono } from '@hono/zod-openapi'
import {
  API_PREFIX,
  OPENAPI_PATH,
  openApiDocument,
  registerDevRoutes,
  withOpenApiPaths,
  withRunHeader,
} from './openapi.js'
import { HTTPException } from 'hono/http-exception'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { problem } from './problem.js'
import { join } from 'node:path'
import { hostname } from 'node:os'
import { randomBytes } from 'node:crypto'
import { logger } from 'hono/logger'
import type { StorageProvider, TargetConfig } from '../types.js'
import { scanTemplates } from '../templates-scan.js'
import { memoizeAsync } from '../concurrency.js'
import { createTargetRegistryView } from '../targets.js'
import { createHistoryProvider } from '../history-provider.js'
import { getEnvironment, isHistoryEnabled, getHistoryRetention } from '../types.js'
import { auditHomeFor } from '../audit-home.js'
import {
  createSourceContext,
  staticSourceResolver,
  registrySourceResolver,
  type SourceContext,
  type SourceContextResolver,
} from './source-context.js'
import { createRefusalRecorder } from './refusal-audit.js'
import { createAuditFailureLogger } from './audit-failure-log.js'
import { authMiddleware } from './middleware/auth.js'
import { originMiddleware } from './middleware/origin.js'
import { principalMiddleware } from './middleware/principal.js'
import { auditMiddleware } from './middleware/audit.js'
import {
  AuthConfigurationError,
  type AuthIdentityProvider,
  elevationMinutesFromManifest,
  resolveAuthProviderFromManifest,
} from '../auth/index.js'
import { createElevationStore } from '../auth/elevation-store.js'
import { createTokenAuth } from './token-auth.js'
import type { TokenAuth } from './middleware/principal.js'
import { createCliLoginStore } from '../auth/cli-login-store.js'
import { authRoutes } from './routes/auth.js'
import {
  AuditConfigSchema,
  AuditConfigurationError,
  createHistoryAuditProvider,
  DEFAULT_AUDIT_CONFIG,
  type AuditConfig,
  type AuditProvider,
} from '../audit/index.js'
import { runAuditPrune } from './audit-prune-runner.js'
import { siteRoutes } from './routes/site.js'
import { pageRoutes } from './routes/pages.js'
import { saveRoutes } from './routes/saves.js'
import { runRoutes } from './routes/runs.js'
import { fragmentRoutes } from './routes/fragments.js'
import { defaultValidatorRegistry } from '../validation/default-registry.js'
import { templateRoutes } from './routes/templates.js'
import { previewRoutes } from './routes/preview.js'
import { publishRoutes } from './routes/publish.js'
import { compareRoutes } from './routes/compare.js'
import { fieldRoutes } from './routes/fields.js'
import { historyRoutes } from './routes/history.js'
import { assetRoutes } from './routes/assets.js'
import { systemRoutes } from './routes/system.js'
import { auditRoutes } from './routes/audit.js'
import { validationRoutes } from './routes/validation.js'
import { healthRoutes } from './routes/health.js'
import { meRoutes } from './routes/me.js'
import { versionRoutes } from './routes/version.js'
import { archiveRoutes } from './routes/archive.js'
import { renameRoutes } from './routes/rename.js'
import { redirectRoutes } from './routes/redirects.js'
import { reviewRoutes } from './routes/review.js'
import { warnOnCapabilityGaps } from '../runtime/capability-gap-warnings.js'
import { isArchived } from '../archive-helpers.js'
import { HookRegistry, validateHookContributions, type HookContribution, type HookWarnSink } from '../hooks/index.js'

export interface BuildHooksRegistryOptions {
  /**
   * Factory contributions from `site.config.ts admin.hooks`.
   * Each contribution carries a `source` + array of phase /
   * handler / options entries.
   *
   * Default per-handler priority is **100** (factory band) when
   * the contribution doesn't specify one explicitly. Site-local
   * factories that want to run last can pass `priority: 1000`
   * via per-entry options.
   */
  contributions?: ReadonlyArray<HookContribution>
  /** Receives a warning for each entry on a phase that isn't fired yet. */
  warn?: HookWarnSink
}

/**
 * Convenience boot helper: construct a HookRegistry, populate it
 * from `admin.hooks` factory contributions, seal it, return it.
 *
 * Per design-hooks.md "Registration (Q4 locked — factory
 * contributions only)". Site-local hooks AND npm-distributed
 * plugins both produce `HookContribution` from a factory call;
 * both wire identically through `admin.hooks` in `site.config.ts`.
 *
 * Sequence:
 *   0. Validate the contributions (`validateHookContributions`);
 *      a malformed one fails boot with a message naming it.
 *   1. For each contribution → for each `hooks[i]` entry →
 *      register with the contribution's source identity.
 *   2. Seal — subsequent registrations throw
 *      RegistrationAfterInitError.
 *
 * `contributions` is optional; an empty registry is a valid
 * result for sites without hooks.
 */
export async function buildHooksRegistry(opts: BuildHooksRegistryOptions = {}): Promise<HookRegistry> {
  const registry = new HookRegistry()
  if (opts.contributions) {
    for (const contribution of validateHookContributions(opts.contributions, opts.warn)) {
      for (const entry of contribution.hooks) {
        // Default factory-supplied hook priority to the factory
        // band (100). Per-entry options.priority overrides.
        const options = { priority: 100, ...(entry.options ?? {}) }
        registry.register(entry.phase, entry.handler, options, contribution.source)
      }
    }
  }
  registry.seal()
  return registry
}
import { startCacheStatsLogger } from './cache-stats-logger.js'

export interface AdminAppOptions {
  /**
   * The identity provider. Defaults to the one `admin.auth` configures;
   * tests pass one built with a local key set.
   */
  authProvider?: AuthIdentityProvider
  /**
   * Pre-built SourceContext — preferred when the caller controls source-content
   * resolution (e.g., derived from a TargetRegistry via createSourceContextFromRegistry).
   * When provided, `storage` is optional (the context carries its own).
   */
  source?: SourceContext
  /**
   * The token setup to share with principal middleware mounted outside
   * this app (the dev server's `/__validation`); built here when absent.
   */
  tokenAuth?: TokenAuth
  siteDir: string
  /** Fallback source storage when `source` is not provided. */
  storage?: StorageProvider
  /** Directory containing template packages. Defaults to siteDir/templates. */
  templatesDir?: string
  /** Directory containing admin customizations (editors, fields). Defaults to siteDir/admin. */
  adminDir?: string
  /** Production mode — editors/fields are pre-bundled at /admin/editors/*.js */
  production?: boolean
  /** @deprecated Pre-initialized target providers. Pass `targetConfigs` for lazy init. */
  targets?: Map<string, StorageProvider>
  /** Target configurations — providers are initialized lazily on first publish/fetch/compare. */
  targetConfigs?: Record<string, TargetConfig>
  /**
   * Whether the source site has at least one archived page (#1305).
   * The boot capability-gap warning fires only then; callers that
   * loaded the site anyway (dev boot) pass the flag so a fresh site
   * boots without the warning. Defaults to true (warn), preserving
   * the previous behavior for callers that don't track archive state.
   * Pass 'defer' when the server never loads the site at boot
   * (`gazetta admin`): no boot warning, and the warning instead fires
   * on the first request that loads the site, once per process.
   */
  anyArchived?: boolean | 'defer'
  /**
   * Disable the periodic cache-stats logger. Defaults to false (logger
   * runs every 5 minutes). Tests pass true to avoid background timers
   * leaking into the test runtime.
   */
  disableCacheStatsLogger?: boolean
  /**
   * Pre-built hook registry. Construct via
   * `buildHooksRegistry({ contributions })` against
   * `manifest.admin?.hooks` from the loaded site config, then pass
   * the sealed registry here. When omitted, hook dispatch is a
   * no-op (sites without hooks pay zero overhead).
   *
   * Tests pass an empty (or pre-populated) registry directly.
   */
  hooks?: HookRegistry
  /**
   * Background validation scanner (Cut 2). Constructed by the boot path
   * via `createValidationScanner({...})` against the resolved source. The
   * admin app mounts the read-side route + SSE channel against this
   * instance. When omitted, `/api/validation/issues` returns an empty list
   * and the SSE channel emits no events.
   */
  validationScanner?: import('../validation/scanner.js').ValidationScanner | null
  /**
   * Validator registry override. Defaults to `defaultValidatorRegistry()`
   * which ships every Cut 1-4 validator. Tests pass a custom registry to
   * exercise the publish-audit + publish-gate paths with synthetic
   * pre-publish-stage validators.
   */
  validators?: import('../validation/registry.js').ValidatorRegistry
  /**
   * Disable the periodic audit retention pruner. Defaults to false
   * (pruner runs at boot + every 6 hours when audit retention is
   * configured). Tests pass true to avoid background timers leaking
   * into the test runtime; the boot pass and the interval both gate
   * on this flag.
   */
  disableAuditRetentionPruner?: boolean
}

type AdminApp = Hono & {
  invalidateTemplatesCache(): void
  /**
   * Drop AdminCache entries for content (page + fragment summaries)
   * across every SourceContext the resolver has built. Called by
   * `gazetta dev`'s file watcher on out-of-band manifest changes
   * (git pull, manual edit, e2e wipes) — those bypass the save
   * handler that would normally invalidate the cache.
   *
   * Production (`gazetta serve`) doesn't have a file watcher;
   * out-of-band changes there are vanishingly rare (manifests are
   * deployed-once artifacts).
   */
  invalidateContentCache(): Promise<void>
}

/**
 * Resolve a per-process instance id for audit JSONL file naming.
 *
 * Chain per `design-logging.md`'s "Multi-instance correlation":
 *   1. `K_REVISION` env (Cloud Run) plus a random 8-char hex suffix:
 *      `K_REVISION` names the revision, and every instance it scales to
 *      shares it. The history audit provider rewrites its whole events
 *      file per event, so two instances on one file would lose events.
 *   2. `os.hostname()` — returns the pod name on K8s default config,
 *      machine hostname elsewhere
 *   3. Random 8-char hex (only when hostname is empty / unavailable)
 *
 * `process.env.HOSTNAME` is NOT in the chain — Linux containers
 * usually have it via the shell, but Node processes exec'd directly
 * may not inherit shell env, so HOSTNAME can be undefined on K8s
 * pods. `os.hostname()` calls gethostname(2) directly and is reliable
 * across runtimes.
 */
function resolveInstanceId(): string {
  if (process.env.K_REVISION) return `${process.env.K_REVISION}-${randomBytes(4).toString('hex')}`
  try {
    const name = hostname()
    if (name) return name
  } catch {
    // hostname() can throw on some Wintertc-style runtimes — fall through.
  }
  return randomBytes(4).toString('hex')
}

/**
 * Create an admin API Hono app. Accepts a single options object.
 *
 * Target providers can be supplied either already-initialized via `targets`
 * (legacy), or as configs via `targetConfigs` (lazy init on first use).
 * Exactly one of these is expected when publish/fetch/compare routes are
 * used; both may be present (pre-initialized entries override configs).
 */
export function createAdminApp(opts: AdminAppOptions): AdminApp {
  const app = new OpenAPIHono()

  app.use(logger())

  const templatesDir = opts.templatesDir ?? join(opts.siteDir, 'templates')
  const adminDir = opts.adminDir ?? join(opts.siteDir, 'admin')

  // scanTemplates spawns a worker thread per template (jiti import + graph
  // hash). On a 50-template project that's ~5s of CPU on every publish +
  // compare. Memoize at the server lifetime — the CLI's file watcher calls
  // invalidateTemplatesCache() below on any template change.
  //
  // Keyed by (dir, root) as a string; different sites on one server would
  // each get their own cache entry. For now there's only one site per
  // server so a single memoize is enough; swap for a Map<key, Memoized> if
  // we go multi-site per process.
  const cachedScan = memoizeAsync(async () =>
    scanTemplates(templatesDir, opts.siteDir.replace(/[\\/]sites[\\/][^\\/]+$/, '')),
  )
  const scan = (tDir: string, root: string) => (tDir === templatesDir ? cachedScan.get() : scanTemplates(tDir, root))

  // Prefer an externally-provided SourceContext. Fall back to constructing
  // one from opts.storage + opts.siteDir, which is the legacy shape.
  //
  // When `opts.source` is provided, its `history` field is used verbatim:
  // - With `opts.targetConfigs` non-empty, the registry resolver below
  //   constructs per-request SourceContext via `createSourceContextFromRegistry`
  //   and wires history through the `buildHistory` callback — `opts.source.history`
  //   is never consulted.
  // - With `opts.targetConfigs` empty/unset, the static resolver returns
  //   `opts.source` directly; the caller owns whether history is wired.
  let source: SourceContext
  if (opts.source) {
    source = opts.source
  } else {
    if (!opts.storage) {
      throw new Error('createAdminApp: either `source` or `storage` must be provided')
    }
    source = createSourceContext({
      storage: opts.storage,
      siteDir: opts.siteDir,
      history: buildHistoryForLegacySource(opts),
    })
  }

  // Capability-gap surface #1 (boot config validate) per
  // `feature-design-process.md`'s capability-gap-UX discipline.
  // Walks targets; warns about runtime capability gaps (e.g., a
  // plain-static target can't emit 301 redirects from archive
  // operations). Non-blocking — admin starts. Operators see the
  // warning during deploy so misconfiguration surfaces early.
  // #1305: only once the site has an archived page. A fresh site
  // gets no warning (the gap still shows in the archive dialog,
  // site health and the publish check). Callers that don't pass
  // `anyArchived` keep the warn-always behavior. 'defer' is for
  // servers that don't load the site at boot (`gazetta admin`):
  // the warning waits for the first request that loads the site,
  // fires once per process, and only if a page is archived.
  if (source.manifest && opts.anyArchived === 'defer') {
    const manifest = source.manifest
    source.onFirstSiteLoad = site => {
      if ([...site.pages.values()].some(page => isArchived(page))) {
        warnOnCapabilityGaps(manifest)
      }
    }
  } else if (source.manifest) {
    warnOnCapabilityGaps(source.manifest, { anyArchived: opts.anyArchived !== false })
  }

  // Build the per-request source resolver. When target configs are
  // declared, routes honor `?target=<name>` to read from any known
  // target. Providers are initialized lazily so dev startup doesn't
  // pay the cost of connecting every cloud target just to serve the
  // editable local one.
  //
  // Without target configs (tests, single-target setups), the resolver
  // is static — always returns the bootstrap source.
  let resolveSource: SourceContextResolver
  if (opts.targetConfigs && Object.keys(opts.targetConfigs).length > 0) {
    // Start with whatever pre-initialized providers the caller supplied
    // (typically the editable source target from bootstrap). Missing
    // providers are built on demand via lazyInit below.
    const providers = new Map(opts.targets ?? [])
    const registry = createTargetRegistryView(providers, opts.targetConfigs)
    resolveSource = registrySourceResolver({
      registry,
      projectSiteDir: source.projectSiteDir,
      manifest: source.manifest,
      gazettaManifest: source.gazettaManifest,
      bootSource: source,
      // The registry's filesystem targets are already content-rooted
      // (path=./targets/<key>); siteDir on the resolved context is empty.
      siteDir: '',
      lazyInit: async name => {
        const config = opts.targetConfigs![name]
        if (!config) return
        // Storage is already a constructed provider (Path X — operator-facing
        // factory ran at config-eval). Init the connection if the provider
        // exposes one (S3 + Azure use this for connectivity probes).
        const storage = config.storage
        const maybeInit = storage as StorageProvider & { init?: () => Promise<void> }
        if (typeof maybeInit.init === 'function') await maybeInit.init()
        providers.set(name, storage)
      },
      // Build a HistoryProvider per target, honoring the site.config.ts
      // `history` block (enabled/retention). Returns undefined when the
      // target has history turned off — routes no-op on absent provider.
      buildHistory: (name, storage) => {
        const config = opts.targetConfigs![name]
        if (!config || !isHistoryEnabled(config)) return undefined
        return createHistoryProvider({ storage, retention: getHistoryRetention(config) })
      },
    })
  } else {
    resolveSource = staticSourceResolver(source)
  }

  // Validator registry built once per app — Cut 1 ships the 5 reference-
  // existence validators; Cut 2+ extend the default registry. Tests can
  // override via opts.validators.
  const validators = opts.validators ?? defaultValidatorRegistry()

  // Principal middleware — extracts upstream identity (Cloudflare
  // Access JWT, X-Forwarded-User header, etc.) per the configured
  // trust mode in `site.config.ts admin.auth`. Falls back to
  // `none`-mode (anonymous + admin role) when no auth is configured.
  // Must run before route registration so handlers see c.var.principal.
  //
  // The auth config sits under SiteManifest.admin.auth as a loose
  // record (per the existing config schema's reserved-slot pattern);
  // we strict-parse it here against the typed AuthConfigSchema and
  // throw a clear AuthConfigurationError if the operator's block is
  // malformed.
  const authProvider = opts.authProvider ?? resolveAuthProviderFromManifest(source.manifest?.admin?.auth)
  // Behind ALB, Gazetta tokens use `Authorization: Bearer` (Q15), which
  // the legacy GAZETTA_TOKEN guard also reads: the two can't share it.
  if (authProvider.trustMode === 'aws-cognito' && process.env.GAZETTA_TOKEN) {
    throw new AuthConfigurationError(
      "GAZETTA_TOKEN can't be used with trust: 'aws-cognito': CLI tokens travel in the Authorization header behind ALB. Unset GAZETTA_TOKEN.",
    )
  }
  // CLI login (design-agent-access.md Q12, Q25): one token setup for
  // every principal middleware on this server.
  const sourceTarget =
    (source.targetName ? source.manifest?.targets?.[source.targetName] : undefined) ??
    Object.values(source.manifest?.targets ?? {}).find(t => t.storage === source.storage)
  const elevations = createElevationStore(source.storage)
  const tokenAuth: TokenAuth = {
    ...(opts.tokenAuth ??
      createTokenAuth({
        trustMode: authProvider.trustMode,
        manifest: source.manifest,
        sourceTarget,
        sourceStorage: source.storage,
      })),
    elevations,
    // The target a request acts on: `?target=`, else the editing source.
    // An elevation's scope follows its environment (Q17).
    environmentOf: c => {
      const name = c.req.query('target')
      const target =
        (name ? (opts.targetConfigs?.[name] ?? source.manifest?.targets?.[name]) : undefined) ?? sourceTarget
      return target ? getEnvironment(target) : undefined
    },
  }
  const rawAuditBlock = source.manifest?.admin?.audit as unknown
  let auditConfig: AuditConfig
  if (rawAuditBlock !== undefined) {
    const parsed = AuditConfigSchema.safeParse(rawAuditBlock)
    if (!parsed.success) {
      throw new AuditConfigurationError(
        `Invalid admin.audit block in site.config.ts: ${parsed.error.issues
          .map(i => `${i.path.join('.')}: ${i.message}`)
          .join('; ')}`,
      )
    }
    auditConfig = parsed.data
  } else {
    auditConfig = DEFAULT_AUDIT_CONFIG
  }
  // Salt env var resolution per design-audit.md "Salt management":
  // GAZETTA_AUDIT_ACTOR_SALT for actor pseudonymization;
  // GAZETTA_AUDIT_SOURCEIP_SALT for source-IP hashing.
  const actorPseudonym = auditConfig.actorPseudonym ?? 'none'
  const recordSourceIp = auditConfig.recordSourceIp ?? 'none'
  const recordUserAgent = auditConfig.recordUserAgent ?? 'none'
  if (actorPseudonym === 'sha256' && !process.env.GAZETTA_AUDIT_ACTOR_SALT) {
    throw new AuditConfigurationError(
      'admin.audit.actorPseudonym: sha256 requires the GAZETTA_AUDIT_ACTOR_SALT environment variable',
    )
  }
  if (recordSourceIp === 'hashed' && !process.env.GAZETTA_AUDIT_SOURCEIP_SALT) {
    throw new AuditConfigurationError(
      'admin.audit.recordSourceIp: hashed requires the GAZETTA_AUDIT_SOURCEIP_SALT environment variable',
    )
  }
  // Build the configured providers. v1 ships only HistoryAuditProvider;
  // v2 sinks (webhook, file, OTel, CloudWatch, etc.) extend the build
  // step here when they ship.
  const auditProviders: AuditProvider[] = []
  const auditStorage = auditStorageFor(source, opts.targetConfigs, opts.targets)
  // The audit file this instance appends to; its pruner trims it at any time.
  const auditInstance = resolveInstanceId()
  if (auditConfig.provider === 'history' && auditStorage) {
    auditProviders.push(
      createHistoryAuditProvider({
        storage: auditStorage,
        instance: auditInstance,
      }),
    )
  }
  // No target with private storage holds the audit log: events are
  // dropped, and a publish says so (design-public-storage.md Q5).
  const auditDropped = auditProviders.length === 0
  // Write requests refused before a route is matched are recorded as
  // `sign-in` rows, within a per-instance allowance (design-audit.md).
  const logAuditFailure = createAuditFailureLogger()
  const refusals = createRefusalRecorder({
    providers: auditProviders,
    logFailure: logAuditFailure,
    trustMode: authProvider.trustMode,
    actorPseudonym,
    actorSalt: process.env.GAZETTA_AUDIT_ACTOR_SALT,
    recordSourceIp,
    sourceIpSalt: process.env.GAZETTA_AUDIT_SOURCEIP_SALT,
    trustedProxyCount: auditConfig.trustedProxyCount,
    recordUserAgent,
  })
  // Mounted ahead of every auth middleware: a refused sign-in must not
  // make the admin look offline (design-offline.md, connection detection).
  app.route('/', healthRoutes())
  // Bearer-token guard (legacy GAZETTA_TOKEN) — orthogonal to
  // upstream-identity extraction; runs before it.
  app.use('/api/*', authMiddleware(refusals))
  const { keys } = tokenAuth
  app.use('/api/*', principalMiddleware(authProvider, tokenAuth, refusals))
  // Where each write came from (Q47): read by revisions and audit events.
  app.use('/api/*', originMiddleware())
  // The preview routes are mounted at `/preview/*` (outside `/api/*`)
  // but render full page/fragment content — they need the same
  // identity extraction so their capability gate has a Principal to
  // check. Bearer-token (`authMiddleware`) is deliberately NOT applied
  // here: the admin's preview iframe fetch doesn't carry the token,
  // and upstream-identity (the configured trust mode) is what gates
  // content reads.
  app.use('/preview/*', principalMiddleware(authProvider, tokenAuth))

  // Audit middleware — per design-audit.md "Recording timing".
  // Resolves admin.audit config; constructs the configured providers;
  // injects c.var.audit so handlers can call `c.var.audit.record(...)`.
  // Defaults to HistoryAuditProvider when admin.audit is absent
  // (zero-config audit; events stored under target's
  // .gazetta/audit/events-{instance}.jsonl).
  app.use(
    '/api/*',
    auditMiddleware({
      providers: auditProviders,
      strict: auditConfig.strict ?? false,
      actorPseudonym,
      actorSalt: process.env.GAZETTA_AUDIT_ACTOR_SALT,
      recordSourceIp,
      sourceIpSalt: process.env.GAZETTA_AUDIT_SOURCEIP_SALT,
      trustedProxyCount: auditConfig.trustedProxyCount,
      trustMode: authProvider.trustMode,
      recordUserAgent,
      logFailure: logAuditFailure,
      refusals,
    }),
  )

  // The versioned API (design-agent-access.md Q42): route modules write
  // paths without the prefix, and the whole set mounts once below.
  const api = new OpenAPIHono()
  api.route('/', siteRoutes(resolveSource))
  // Archive + rename routes must register BEFORE pageRoutes /
  // fragmentRoutes — those modules use `:name{.+}` greedy regex
  // parameters that would capture `landing/archive` (or `/rename`)
  // when these routes' literal-suffix paths would correctly capture
  // `landing` + the suffix. First-match-wins in Hono's routing trie
  // means specific suffixes register first.
  api.route('/', archiveRoutes(resolveSource, { scanner: opts.validationScanner ?? null }))
  api.route('/', renameRoutes(resolveSource))
  // Manual Redirect creation (`POST /api/{page,fragment}-redirects`). Per
  // `design-redirect-ui.md` Q2, two parallel routes with literal
  // capability gates + a shared handler body. Registers BEFORE the
  // greedy `pages` / `fragments` matchers — same first-match-wins
  // consideration as archive + rename above.
  api.route('/', redirectRoutes(resolveSource))
  api.route('/', reviewRoutes(resolveSource, { auditProviders }))
  api.route(
    '/',
    saveRoutes(resolveSource, validators, templatesDir, {
      hooks: opts.hooks,
      scanner: opts.validationScanner ?? null,
    }),
  )
  api.route(
    '/',
    runRoutes(resolveSource, validators, templatesDir, {
      hooks: opts.hooks,
      scanner: opts.validationScanner ?? null,
    }),
  )
  api.route(
    '/',
    pageRoutes(resolveSource, validators, templatesDir, {
      hooks: opts.hooks,
      scanner: opts.validationScanner ?? null,
    }),
  )
  api.route(
    '/',
    fragmentRoutes(resolveSource, validators, templatesDir, {
      hooks: opts.hooks,
      scanner: opts.validationScanner ?? null,
    }),
  )
  api.route(
    '/',
    templateRoutes(resolveSource, templatesDir, adminDir, opts.production, {
      scanner: opts.validationScanner ?? null,
    }),
  )
  api.route(
    '/',
    publishRoutes(resolveSource, opts.targets, opts.targetConfigs, templatesDir, scan, {
      hooks: opts.hooks,
      validators,
      auditDropped,
    }),
  )
  api.route('/', compareRoutes(resolveSource, opts.targets, opts.targetConfigs, templatesDir, scan))
  api.route('/', fieldRoutes(resolveSource, adminDir))
  api.route(
    '/',
    historyRoutes(resolveSource, opts.targets, opts.targetConfigs, { scanner: opts.validationScanner ?? null }),
  )
  api.route('/', assetRoutes(resolveSource, { hooks: opts.hooks, scanner: opts.validationScanner ?? null }))
  api.route('/', systemRoutes(resolveSource))
  api.route('/', auditRoutes({ providers: auditProviders }))
  api.route('/', validationRoutes({ scanner: opts.validationScanner ?? null }))
  api.route('/', meRoutes())
  api.route(
    '/',
    authRoutes({
      store: createCliLoginStore(source.storage),
      keys,
      elevations,
      elevationMinutes: elevationMinutesFromManifest(source.manifest?.admin?.auth),
      trustMode: authProvider.trustMode,
      cloudflareServiceToken: () => {
        const clientId = process.env.GAZETTA_CF_ACCESS_CLIENT_ID
        const clientSecret = process.env.GAZETTA_CF_ACCESS_CLIENT_SECRET
        return clientId && clientSecret ? { clientId, clientSecret } : undefined
      },
    }),
  )
  app.route(API_PREFIX, api)
  // Outside the versioned API: preview (Q5), and the version route, which
  // a client calls before it knows which major to use (Q42, Q43). Health
  // is mounted above, before the auth middlewares.
  app.route('/', previewRoutes(resolveSource, templatesDir))
  app.route('/', versionRoutes())

  // Errors as problem+json (design-agent-access.md Q45). Registered after
  // every route: an unknown API path answers a problem, not the host's
  // plain-text 404 (a mounted sub-app's notFound handler is never used), and
  // an unhandled throw answers a problem, not Hono's plain-text 500.
  // The OpenAPI document of every route registered above (Q5, Q44).
  registerDevRoutes(app)
  app.get(OPENAPI_PATH, c =>
    c.json(withRunHeader(withOpenApiPaths(app.getOpenAPI31Document(openApiDocument(new URL(c.req.url).pathname))))),
  )
  app.all('/api/*', c => problem(c, 404, 'NOT_FOUND', `No API route for ${c.req.method} ${c.req.path}`))
  app.onError((err, c) => {
    if (err instanceof HTTPException && err.status < 500) {
      return problem(
        c,
        err.status as ContentfulStatusCode,
        err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST',
        err.message,
      )
    }
    console.error(`  [admin-api] ${c.req.method} ${c.req.path} failed:`, err)
    return problem(c, 500, 'INTERNAL', 'The admin API hit an unexpected error.')
  })

  // Periodic cache stats log — fires every 5 minutes against the
  // bootstrap source's cache, which the resolver shares with the boot
  // target's context. Runs unobtrusively (timer.unref()
  // means it never blocks process exit). Tests pass
  // `disableCacheStatsLogger: true` to avoid background timers; the
  // route at /api/v1/system/cache/stats still exposes on-demand
  // snapshots either way.
  if (!opts.disableCacheStatsLogger) {
    startCacheStatsLogger({ cache: source.cache })
  }

  // Audit retention pruner — when admin.audit.retention is configured
  // (events cap and/or maxAgeMonths), evict old / overflow events at
  // boot + every 6 hours per design-audit.md "Retention". No-op when
  // retention isn't configured (operator opted out / never opted in).
  // Same pattern as the cache stats logger: timer.unref() so it never
  // blocks process exit; tests pass `disableAuditRetentionPruner:
  // true` to keep background work out of the test runtime.
  if (
    !opts.disableAuditRetentionPruner &&
    auditConfig.provider === 'history' &&
    auditStorage &&
    auditConfig.retention &&
    (auditConfig.retention.events !== undefined || auditConfig.retention.maxAgeMonths)
  ) {
    const retentionConfig = auditConfig.retention
    const runPrune = () =>
      runAuditPrune({
        // Where the audit log is kept, which may not be the source (Q5).
        storage: auditStorage,
        retentionConfig: {
          events: retentionConfig.events,
          maxAgeMonths: retentionConfig.maxAgeMonths ?? null,
        },
        instance: auditInstance,
      })
    // Boot pass.
    void runPrune()
    // 6-hour interval (21_600_000 ms). unref() so the process can exit
    // independently of this timer.
    const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000
    const timer = setInterval(runPrune, PRUNE_INTERVAL_MS)
    timer.unref()
  }

  // Exposed for the CLI's template file watcher: clears the memoized scan
  // so the next publish/compare picks up template edits. Not part of the
  // Hono Request interface — the CLI casts the return.
  const appWithInvalidate = app as unknown as AdminApp
  appWithInvalidate.invalidateTemplatesCache = () => cachedScan.invalidate()
  appWithInvalidate.invalidateContentCache = async () => {
    await resolveSource.forEachBuilt(async ctx => {
      await Promise.all([ctx.cache.invalidatePrefix('pages:'), ctx.cache.invalidatePrefix('fragments:')])
    })
  }
  return appWithInvalidate
}

/**
 * Legacy path: caller passed raw `opts.storage` rather than a
 * SourceContext. No target name is available; default history to
 * enabled with default retention, assuming the common single-target
 * setup. Skipped when targetConfigs is absent — historical behavior
 * (tests that rely on no `.gazetta/` writes happening).
 */
/**
 * Where the history audit provider writes (design-public-storage.md Q5):
 * the source target if its storage is private, else the first target in
 * `site.config.ts` order whose storage is private, else nowhere. Without
 * target configs, or a source that isn't a configured target, the
 * source's own storage as before.
 */
function auditStorageFor(
  source: SourceContext,
  configs: Record<string, TargetConfig> | undefined,
  storages: ReadonlyMap<string, StorageProvider> | undefined,
): StorageProvider | undefined {
  if (!configs || !source.targetName || !configs[source.targetName]) return source.storage
  const home = auditHomeFor(source.targetName, configs)
  if (home.kind === 'self') return source.storage
  if (home.kind === 'target') return storages?.get(home.name) ?? configs[home.name].storage
  return undefined
}

function buildHistoryForLegacySource(opts: AdminAppOptions) {
  const configs = opts.targetConfigs
  if (!configs) return undefined
  // Pick the first editable target's config as the best-effort stand-in.
  // Non-editable targets don't receive saves anyway, so the legacy
  // single-storage path is necessarily an editable one.
  const firstEditable = Object.entries(configs).find(([, c]) => isHistoryEnabled(c))
  if (!firstEditable) return undefined
  return createHistoryProvider({
    storage: opts.storage!,
    retention: getHistoryRetention(firstEditable[1]),
  })
}
