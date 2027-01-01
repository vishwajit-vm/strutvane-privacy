/**
 * `@strutvane/privacy/provider`: wires the privacy package into an app. The installer lists
 * {@link PrivacyServiceProvider} in `bootstrap/providers.ts`.
 *
 * It connects to the app only through the framework's public seams (integration map):
 *
 * - **HTTP:** the API, added with `app.addRoutes` under `path` in the `api` middleware group
 *   (CSRF for unsafe methods, `throttle:api`).
 * - **Container tokens:** consumes `PolicyRegistryToken`, `EventBusToken`, `LoggerToken`,
 *   `ClockToken`, `RateLimitStoreToken`, `StorageManagerToken`, `EncrypterToken`, `KeyringToken`,
 *   `UrlSignerToken`, `MailManagerToken`, `NotificationManagerToken`, `NotificationsConfigToken`,
 *   `QueueManagerToken`, and the app's `PrivacyReauthToken` / `PrivacyTenantsToken` when bound;
 *   provides `PrivacyRegistryToken` (in `register()`, so any provider can add sources in its
 *   `boot()`) and `PrivacyToken`.
 * - **Domain events:** emits `privacy.request.changed` and `privacy.consent.changed`.
 * - **Commands and schedule:** `privacy:sources`, `privacy:process` (every 15 minutes),
 *   `privacy:prune` (daily), `privacy:audit-verify`. With tenancy on, `privacy:process` is not
 *   scheduled and the scheduled prune covers the global sources only (per-team work needs
 *   `--tenant`): the boot warns with how to schedule them per tenant.
 *
 * Failure scenarios:
 * - **Invalid `config/privacy.ts`:** the boot fails naming the setting.
 * - **`exports.disk` unknown or public:** the boot fails (exports are never served by URL).
 * - **`confirmation: 'reauth'` (exports or erasure) without `PrivacyReauthToken`:** the boot
 *   fails.
 * - **Tenancy on and the privacy tables without a tenant column:** every request answers `503`,
 *   logged with `privacy_tables_not_tenant_scoped` (one team must never see another's requests).
 * - **`enabled: false`:** no route, no job, no service (the registry still exists, so other
 *   providers that register sources keep working).
 * - **No queue** (or it can't take a job): requests stay due and `privacy:process` runs them.
 * - **No mailer route for a user:** a code-confirmed erasure is cancelled with `503` (logged).
 * - **No notification manager:** no notifications; everything else works.
 *
 * @module
 */
import {
  type Application,
  EncrypterToken,
  KeyringToken,
  MailManagerToken,
  NotificationManagerToken,
  NotificationsConfigToken,
  PolicyRegistryToken,
  RateLimitStoreToken,
  ServiceProvider,
  StorageManagerToken,
  UrlSignerToken,
} from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import { ClockToken, EventBusToken, HooksToken, LoggerToken } from '@strutvane/framework/core'
import { currentTenant } from '@strutvane/framework/database'
import { type DispatchOptions, defineJob, QueueManagerToken } from '@strutvane/framework/queue'
import { AuditChain } from './audit.ts'
import { builtinSources } from './builtins.ts'
import { privacyCommands } from './commands.ts'
import { PrivacyReauthToken } from './confirm.ts'
import { configError, errorFields as errorFieldsOf } from './errors.ts'
import { ExportFiles } from './files.ts'
import { packagesSource } from './hooks.ts'
import { createHandlers, type PrivacyHandlers } from './http/handlers.ts'
import { createLimiter } from './limiter.ts'
import { createNotifier, type PrivacyBus } from './notify.ts'
import { createPseudonyms } from './refs.ts'
import { type PrivacyJobs, PrivacyService } from './service.ts'
import { CONFIG_KEY, type PrivacySettings, resolveSettings } from './settings.ts'
import { PrivacyRegistry, PrivacyRegistryToken } from './source.ts'
import { PrivacyStore } from './store.ts'
import { PrivacyTenantsToken, PrivacyToken } from './tokens.ts'

export { PrivacyReauthToken } from './confirm.ts'
export { PrivacyRegistryToken } from './source.ts'
export { PrivacyTenantsToken, PrivacyToken } from './tokens.ts'

/** The queue job names (stable: they travel in job payloads). */
export const EXPORT_JOB = 'privacy.export'
export const ERASE_JOB = 'privacy.erase'

/**
 * The service provider (see the module docs).
 *
 * @example
 * // bootstrap/providers.ts
 * const providers: readonly AnyProvider[] = [AppServiceProvider, PrivacyServiceProvider, PrivacySourcesProvider]
 */
export class PrivacyServiceProvider extends ServiceProvider {
  #settings: PrivacySettings | undefined

  /** The resolved settings (after `register()`). */
  get settings(): PrivacySettings | undefined {
    return this.#settings
  }

  override register(app: Application): void {
    const repository = app.configRepository
    const settings = resolveSettings(
      repository.has(CONFIG_KEY) ? repository.get(CONFIG_KEY) : undefined,
    )
    this.#settings = settings
    // Always bound, so providers that register sources work even with the package switched off.
    if (!app.container.has(PrivacyRegistryToken))
      app.container.value(PrivacyRegistryToken, new PrivacyRegistry())
    if (!settings.enabled) return
    // Resolved on first request: the logger and the rate-limit store are bound by then.
    let handlers: PrivacyHandlers | undefined
    const ready = (): PrivacyHandlers => {
      if (handlers === undefined) {
        const clock = app.make(ClockToken)
        handlers = createHandlers({
          settings,
          service: () => app.make(PrivacyToken),
          limiter: createLimiter(() => app.make(RateLimitStoreToken), settings.rateLimits),
          logger: app.make(LoggerToken).child({ module: 'privacy' }),
          now: () => clock.now(),
        })
      }
      return handlers
    }
    app.addRoutes(
      (router) => {
        router.get('/requests', (ctx) => ready().list(ctx)).name('privacy.requests.index')
        router.post('/requests', (ctx) => ready().create(ctx)).name('privacy.requests.store')
        router.get('/requests/{id}', (ctx) => ready().show(ctx)).name('privacy.requests.show')
        router
          .post('/requests/{id}/confirm', (ctx) => ready().confirm(ctx))
          .name('privacy.requests.confirm')
        router
          .post('/requests/{id}/cancel', (ctx) => ready().cancel(ctx))
          .name('privacy.requests.cancel')
        router
          .get('/requests/{id}/download', (ctx) => ready().download(ctx))
          .name('privacy.requests.download')
        router.get('/consents', (ctx) => ready().consents(ctx)).name('privacy.consents.index')
        router
          .put('/consents/{purpose}', (ctx) => ready().setConsent(ctx))
          .name('privacy.consents.update')
        router.get('/admin/requests', (ctx) => ready().adminList(ctx)).name('privacy.admin.index')
        router
          .post('/admin/requests', (ctx) => ready().adminCreate(ctx))
          .name('privacy.admin.store')
        router
          .get('/admin/requests/{id}', (ctx) => ready().adminShow(ctx))
          .name('privacy.admin.show')
        router
          .post('/admin/requests/{id}/confirm', (ctx) => ready().adminConfirm(ctx))
          .name('privacy.admin.confirm')
        router
          .post('/admin/requests/{id}/cancel', (ctx) => ready().adminCancel(ctx))
          .name('privacy.admin.cancel')
      },
      { prefix: settings.path, group: 'api' },
    )
    for (const command of privacyCommands(
      () => app.make(PrivacyToken),
      () => app.make(PrivacyRegistryToken),
      (work) => app.run(work),
    ))
      app.addCommand(command)
    // In a tenancy app the per-team work needs --tenant (0.4.2 can't list tenants, RFC §11 gap
    // 6), so the app schedules it per tenant (the boot says how); the scheduled prune then covers
    // the global sources only.
    const tenancy = tenancyOn(app)
    app.addSchedule((schedule) => {
      if (!tenancy) schedule.command('privacy:process').everyFifteenMinutes()
      schedule.command('privacy:prune').daily()
    })
  }

  override boot(app: Application): void {
    const settings = this.#settings ?? resolveSettings(undefined)
    if (!settings.enabled) return
    const container = app.container
    checkDisk(app, settings)
    const reauth =
      settings.erasure.confirmation === 'reauth' || settings.exports.confirmation === 'reauth'
    if (reauth && !container.has(PrivacyReauthToken))
      throw configError(
        "confirmation is 'reauth', but nothing is bound to PrivacyReauthToken: bind your re-authentication check in a provider's register(), or use confirmation: 'code'",
      )
    const logger = container.make(LoggerToken).child({ module: 'privacy' })
    const tenancy = tenancyOn(app)
    if (tenancy) {
      // Unscheduled, expired exports and finished requests are never pruned: say so loudly.
      logger.warn('privacy: schedule privacy:process and privacy:prune per tenant', {
        hint: "Tenancy is on, so they need --tenant=<uuid>: add schedule.command('privacy:process', ['--tenant=<uuid>']).everyFifteenMinutes() (and privacy:prune daily) for your tenants.",
      })
      if (!container.has(PrivacyTenantsToken))
        logger.warn('privacy: a user erasure reaches only the team it was asked in', {
          hint: "Bind PrivacyTenantsToken (tenantsOf(user)) so a user's own export or erasure covers every team they belong to.",
        })
    }
    warnIfLogMailer(app, settings, logger)
    const clock = container.make(ClockToken)
    const now = (): number => clock.now()
    const refs = createPseudonyms(container.make(KeyringToken))
    const store = new PrivacyStore({ tenant: () => currentTenant(), tenancy })
    const registry = container.make(PrivacyRegistryToken)
    registry.register(...builtinSources(store))
    // What other packages hold about the person (auth's sessions, tokens, team memberships…),
    // reached through the privacy.collect / privacy.erase hooks: add-ons can't import this
    // package to register sources of their own (#30).
    registry.register(
      packagesSource(
        () => (container.has(HooksToken) ? container.make(HooksToken) : undefined),
        () => store.connection(),
      ),
    )
    const exportJob = defineJob<{ readonly id: string }>({
      name: EXPORT_JOB,
      tries: 1,
      async handle(data, ctx) {
        await app.make(PrivacyToken).runExport(String(data.id), ctx.signal)
      },
    })
    const eraseJob = defineJob<{ readonly id: string }>({
      name: ERASE_JOB,
      tries: 1,
      async handle(data) {
        await app.make(PrivacyToken).runErasure(String(data.id))
      },
    })
    if (container.has(QueueManagerToken)) {
      const queue = container.make(QueueManagerToken)
      queue.jobs.register(exportJob)
      queue.jobs.register(eraseJob)
    }
    // Queued only after the caller's transaction commits (A-19). In a teams app the request runs
    // in a tenant transaction, and the default sync queue ran the job at once, in its own tenant
    // transaction on another pooled connection: it could not see the uncommitted `pending` row,
    // its claim found nothing, and the export stayed pending forever. Outside a transaction the
    // job is pushed at once, as before.
    const jobs: PrivacyJobs = {
      async export(id, delay) {
        await exportJob.dispatch({ id }, afterCommit(delay))
      },
      async erase(id, delay) {
        await eraseJob.dispatch({ id }, afterCommit(delay))
      },
    }
    const service = new PrivacyService({
      settings,
      store,
      audit: new AuditChain(refs, now, tenancy),
      refs,
      registry,
      files: new ExportFiles({
        storage: () => app.make(StorageManagerToken),
        disk: settings.exports.disk,
        encrypter: () => app.make(EncrypterToken),
        maxBytes: settings.exports.maxBytes,
      }),
      signer: () => app.make(UrlSignerToken),
      policies: () => app.make(PolicyRegistryToken),
      mailer: () => (container.has(MailManagerToken) ? app.make(MailManagerToken) : undefined),
      reauth: () => (container.has(PrivacyReauthToken) ? app.make(PrivacyReauthToken) : undefined),
      tenants: () =>
        container.has(PrivacyTenantsToken) ? app.make(PrivacyTenantsToken) : undefined,
      notifier: createNotifier({
        via: settings.notify,
        bus: () => app.make(EventBusToken) as unknown as PrivacyBus,
        notifications: () =>
          container.has(NotificationManagerToken) ? app.make(NotificationManagerToken) : undefined,
        userType: () =>
          container.has(NotificationsConfigToken)
            ? app.make(NotificationsConfigToken).bell.userType
            : 'users',
        logger,
      }),
      jobs,
      now,
      logger,
      tenancy,
    })
    container.value(PrivacyToken, service)
  }
}

export default PrivacyServiceProvider

/** Does `config/tenancy.ts` say `enabled: true`? */
function tenancyOn(app: Application): boolean {
  const repository = app.configRepository
  const tenancy: unknown = repository.has('tenancy') ? repository.get('tenancy') : undefined
  return (tenancy as { readonly enabled?: unknown } | undefined)?.enabled === true
}

/**
 * The export disk must exist and must not be public: exports are personal data and are only ever
 * handed out through the signed, single-use download.
 */
function checkDisk(app: Application, settings: PrivacySettings): void {
  const disk = settings.exports.disk
  const names = app.make(StorageManagerToken).names()
  if (!names.includes(disk))
    throw configError(
      `exports.disk names "${disk}", which config/filesystems.ts doesn't define (disks: ${names.join(', ')})`,
    )
  const repository = app.configRepository
  const filesystems: unknown = repository.has('filesystems')
    ? repository.get('filesystems')
    : undefined
  const disks = (filesystems as { readonly disks?: unknown } | undefined)?.disks
  const entry =
    typeof disks === 'object' && disks !== null && Object.hasOwn(disks, disk)
      ? (disks as Readonly<Record<string, unknown>>)[disk]
      : undefined
  const settingsOf = entry as { readonly visibility?: unknown; readonly url?: unknown } | undefined
  // A disk with a URL is served (by the app, a web server or a CDN): never for exports.
  if (settingsOf?.visibility === 'public' || settingsOf?.url !== undefined || disk === 'public')
    throw configError(
      `exports.disk "${disk}" is a public disk (public visibility or a url): use a private one (the default local disk is private)`,
    )
}

/**
 * A code sent through the `log` mailer lands in the log files, where anyone who reads logs can
 * confirm an erasure: warned outside development.
 */
function warnIfLogMailer(app: Application, settings: PrivacySettings, logger: Logger): void {
  const usesCode =
    settings.erasure.confirmation === 'code' || settings.exports.confirmation === 'code'
  if (!usesCode || !app.container.has(MailManagerToken)) return
  const repository = app.configRepository
  const appConfig: unknown = repository.has('app') ? repository.get('app') : undefined
  const env = (appConfig as { readonly env?: unknown } | undefined)?.env
  if (typeof env === 'string' && ['local', 'development', 'testing', 'test'].includes(env)) return
  try {
    const manager = app.make(MailManagerToken)
    const mailer = manager.mailer(settings.erasure.mailer)
    if (mailer.transportName === 'log')
      logger.warn('privacy: confirmation codes are mailed through the log mailer', {
        hint: 'Codes would be written to the logs: configure a real mailer (MAIL_MAILER) or set erasure.mailer.',
      })
  } catch (error) {
    logger.warn('privacy: the mailer for confirmation codes is not usable', errorFieldsOf(error))
  }
}

/** Dispatch options: after the current transaction commits, with an optional delay (seconds). */
function afterCommit(delay: number): DispatchOptions {
  return delay > 0 ? { afterCommit: true, delay } : { afterCommit: true }
}
