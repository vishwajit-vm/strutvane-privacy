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
 *   `privacy:prune` (daily), `privacy:audit-verify`. With tenancy on, the two are not scheduled
 *   (they need `--tenant`): the boot logs how to schedule them per tenant.
 *
 * Failure scenarios:
 * - **Invalid `config/privacy.ts`:** the boot fails naming the setting.
 * - **`exports.disk` unknown or public:** the boot fails (exports are never served by URL).
 * - **`erasure.confirmation: 'reauth'` without `PrivacyReauthToken`:** the boot fails.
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
import { ClockToken, EventBusToken, LoggerToken } from '@strutvane/framework/core'
import { currentTenant } from '@strutvane/framework/database'
import { defineJob, QueueManagerToken } from '@strutvane/framework/queue'
import { AuditChain } from './audit.ts'
import { builtinSources } from './builtins.ts'
import { privacyCommands } from './commands.ts'
import { PrivacyReauthToken } from './confirm.ts'
import { configError } from './errors.ts'
import { ExportFiles } from './files.ts'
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
    // In a tenancy app the commands need --tenant (0.4.2 can't list tenants, RFC §11 gap 6):
    // the app schedules them per tenant itself; a schedule without one would only fail.
    if (!tenancyOn(app))
      app.addSchedule((schedule) => {
        schedule.command('privacy:process').everyFifteenMinutes()
        schedule.command('privacy:prune').daily()
      })
  }

  override boot(app: Application): void {
    const settings = this.#settings ?? resolveSettings(undefined)
    if (!settings.enabled) return
    const container = app.container
    checkDisk(app, settings)
    if (settings.erasure.confirmation === 'reauth' && !container.has(PrivacyReauthToken))
      throw configError(
        "erasure.confirmation is 'reauth', but nothing is bound to PrivacyReauthToken: bind your re-authentication check in a provider's register(), or use confirmation: 'code'",
      )
    const logger = container.make(LoggerToken).child({ module: 'privacy' })
    if (tenancyOn(app))
      logger.info('privacy: schedule privacy:process and privacy:prune per tenant', {
        hint: "Tenancy is on, so they need --tenant=<uuid>: add schedule.command('privacy:process', ['--tenant=<uuid>']).everyFifteenMinutes() (and privacy:prune daily) for your tenants.",
      })
    const clock = container.make(ClockToken)
    const now = (): number => clock.now()
    const refs = createPseudonyms(container.make(KeyringToken))
    const store = new PrivacyStore({ tenant: () => currentTenant() })
    const registry = container.make(PrivacyRegistryToken)
    registry.register(...builtinSources(store))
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
    const jobs: PrivacyJobs = {
      async export(id, delay) {
        await (delay > 0
          ? exportJob.with({ id }).delay(delay).dispatch()
          : exportJob.dispatch({ id }))
      },
      async erase(id, delay) {
        await (delay > 0
          ? eraseJob.with({ id }).delay(delay).dispatch()
          : eraseJob.dispatch({ id }))
      },
    }
    const service = new PrivacyService({
      settings,
      store,
      audit: new AuditChain(refs, now),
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
  const visibility = (entry as { readonly visibility?: unknown } | undefined)?.visibility
  if (visibility === 'public' || disk === 'public')
    throw configError(
      `exports.disk "${disk}" is a public disk: use a private one (the default local disk is private)`,
    )
}
