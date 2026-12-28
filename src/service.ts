/**
 * The privacy service: every operation with its checks (RFC §4–§9). The HTTP handlers, the jobs
 * and the commands all call it, so the rules live in one place.
 *
 * **Who:** the self-service operations take the signed-in actor and only ever act on that actor
 * as the subject (no input names a user); the admin operations ask the `PrivacyRequest` policy
 * first. A request is found by id **and** by who may see it; anything else is the same
 * `404 privacy_not_found`.
 *
 * **State changes are atomic** (`PrivacyStore.transition`): a job delivered twice, two clicks on
 * "confirm", a download link opened twice and a cancel racing the job each have exactly one winner.
 *
 * @module
 */
import {
  type AuthUser,
  type HttpContext,
  isValidAddress,
  type MailManager,
  type PolicyRegistry,
  type UrlSigner,
} from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import { currentTenant, runWithTenant, sql } from '@strutvane/framework/database'
import type { AuditChain, AuditEntry } from './audit.ts'
import { codeHash, codeMatches, ErasureCodeMail, newCode, type PrivacyReauth } from './confirm.ts'
import { eraseAll } from './eraser.ts'
import { errorFields, PrivacyProblem } from './errors.ts'
import { buildExport, ExportFailure } from './exporter.ts'
import { ExportFileError, type ExportFiles } from './files.ts'
import { invalid, issue } from './http/request.ts'
import { formatMessage } from './messages.ts'
import type { PrivacyNotifier } from './notify.ts'
import { rowModel } from './orm.ts'
import { type CreateContext, may } from './policy.ts'
import type { Pseudonyms } from './refs.ts'
import type { PrivacySettings, PurposeSettings } from './settings.ts'
import type { PrivacyRegistry, PrivacySubject } from './source.ts'
import type {
  PrivacyStore,
  RequestKind,
  RequestPage,
  RequestReport,
  RequestStatus,
  SourceOutcome,
  StoredRequest,
} from './store.ts'
import type { PrivacyTenants } from './tokens.ts'

/** How many times a request's work is started before it fails for good. */
export const MAX_RUNS: number = 3

/** A `running` request whose worker went quiet this long ago may be taken over. */
export const STALE_MS: number = 30 * 60_000

const ID = /^[1-9][0-9]{0,14}$/
const ACTOR_ID = /^[A-Za-z0-9_.:@-]{1,128}$/
const HOUR = 3_600_000

/**
 * Who is acting: an actor's type and id.
 *
 * @example
 * const actor: ActorRef = { type: 'user', id: '7' }
 */
export interface ActorRef {
  readonly type: string
  readonly id: string
}

/**
 * A request as the API shows it.
 *
 * @example
 * const view: RequestView = { id: '5', kind: 'export', status: 'ready', … }
 */
export interface RequestView {
  readonly id: string
  readonly kind: RequestKind
  readonly status: RequestStatus
  readonly requested_by: 'self' | 'admin'
  readonly requested_at: string
  readonly confirmed_at: string | null
  readonly scheduled_for: string | null
  readonly finished_at: string | null
  readonly expires_at: string | null
  readonly downloaded_at: string | null
  readonly report: RequestReport | null
  readonly download_url?: string
  readonly user?: { readonly type: string; readonly id: string | null }
}

/**
 * One consent purpose as the API shows it.
 *
 * @example
 * const view: ConsentView = { purpose: 'newsletter', description: 'News', version: '2', granted: false, current: false, recorded_at: null, recorded_version: '1' }
 */
export interface ConsentView {
  readonly purpose: string
  readonly description: string
  /** The purpose's current version. */
  readonly version: string
  /** Granted for the current version (a grant of an older wording doesn't count). */
  readonly granted: boolean
  /** Is the latest record about the current version? */
  readonly current: boolean
  readonly recorded_at: string | null
  readonly recorded_version: string | null
}

/**
 * Starting the jobs (the provider binds them to the framework's queue).
 *
 * @example
 * const jobs: PrivacyJobs = { export: async (id, delay) => {}, erase: async (id, delay) => {} }
 */
export interface PrivacyJobs {
  export(requestId: string, delaySeconds: number): Promise<void>
  erase(requestId: string, delaySeconds: number): Promise<void>
}

/**
 * What the service needs.
 *
 * @example
 * new PrivacyService({ settings, store, audit, refs, registry, files, … })
 */
export interface PrivacyServiceOptions {
  readonly settings: PrivacySettings
  readonly store: PrivacyStore
  readonly audit: AuditChain
  readonly refs: Pseudonyms
  readonly registry: PrivacyRegistry
  readonly files: ExportFiles
  readonly signer: () => UrlSigner
  readonly policies: () => PolicyRegistry
  readonly mailer: () => MailManager | undefined
  readonly reauth: () => PrivacyReauth | undefined
  readonly tenants: () => PrivacyTenants | undefined
  readonly notifier: PrivacyNotifier
  readonly jobs: PrivacyJobs
  readonly now: () => number
  readonly logger: Logger
  /** Tenancy is on (the package's tables are per tenant). */
  readonly tenancy?: boolean
}

/**
 * The outcome of a background run.
 *
 * @example
 * const outcome: RunOutcome = 'not_due'
 */
export type RunOutcome = 'done' | 'failed' | 'retry' | 'not_due' | 'skipped'

/**
 * Counts from one `privacy:prune` run.
 *
 * @example
 * const counts: PruneCounts = { sources: { comments: 3 }, exportsExpired: 1, codesExpired: 0, requests: 4 }
 */
export interface PruneCounts {
  readonly sources: Readonly<Record<string, number>>
  readonly exportsExpired: number
  readonly codesExpired: number
  readonly requests: number
}

/**
 * The service (see the module docs).
 *
 * @example
 * const service = app.make(PrivacyToken)
 * await service.hasConsent(user, 'newsletter')
 */
export class PrivacyService {
  readonly #o: PrivacyServiceOptions

  constructor(options: PrivacyServiceOptions) {
    this.#o = options
  }

  /** The resolved settings. */
  get settings(): PrivacySettings {
    return this.#o.settings
  }

  /**
   * The pseudonym of a user (what the audit chain and pseudonymised rows hold): auditors compute
   * it to find a person's records.
   *
   * @example
   * service.privacyRef('user', '42') // 'p1_…'
   */
  privacyRef(type: string, id: string): string {
    return this.#o.refs.of(type, id)
  }

  // ---------------------------------------------------------------- self-service

  /**
   * The actor's own requests, newest first.
   *
   * @example
   * await service.listMine(ctx.user)
   */
  async listMine(user: AuthUser | null): Promise<RequestView[]> {
    const me = this.#subjectActor(user)
    const requests = await this.#o.store.forUser(me.type, me.id, 50)
    return requests.map((request) => this.#view(request, false))
  }

  /**
   * File a request for the actor's own data.
   *
   * @example
   * await service.request(ctx, 'export')
   */
  async request(ctx: HttpContext, kind: RequestKind): Promise<RequestView> {
    const me = this.#subjectActor(ctx.user)
    return this.#create(ctx, kind, me, me, 'self', 'full')
  }

  /**
   * One of the actor's requests (with a fresh download link while an export is ready).
   *
   * @example
   * await service.show(ctx.user, '5')
   */
  async show(user: AuthUser | null, id: string): Promise<RequestView> {
    const me = this.#subjectActor(user)
    const request = await this.#mine(me, id)
    return this.#view(request, false, this.#downloadUrl(request, me))
  }

  /**
   * Confirm a request the actor asked for (a code, or the app's re-authentication check): an
   * export is then built, an erasure scheduled.
   *
   * @example
   * await service.confirm(ctx, '6', 'K7Q2M9XC4D', false)
   */
  async confirm(ctx: HttpContext, id: string, code: unknown, admin: boolean): Promise<RequestView> {
    const me = admin ? this.#actor(ctx.user) : this.#subjectActor(ctx.user)
    // Admin side: the policy first, so a non-admin learns nothing about which ids exist.
    if (admin) await this.#mayView(ctx.user)
    const request = admin ? await this.#adminRequest(id) : await this.#mine(me, id)
    // Only the person who asked confirms: the code went to them.
    const asked =
      request.requesterType === me.type &&
      request.requesterId === me.id &&
      request.requestedBy === (admin ? 'admin' : 'self')
    if (!asked) throw new PrivacyProblem(admin ? 'privacy_forbidden' : 'privacy_not_found')
    if (admin && !(await this.#mayCreate(ctx.user, request)))
      throw new PrivacyProblem('privacy_forbidden')
    if (request.status !== 'awaiting_confirmation')
      throw new PrivacyProblem('privacy_invalid_state', { params: { action: 'confirmed' } })
    const now = this.#o.now()
    if (this.#confirmation(request.kind) === 'reauth') {
      if (!(await this.#reauthenticated(ctx))) throw new PrivacyProblem('privacy_reauth_required')
    } else {
      // A missing code is a malformed request, not a wrong guess: it uses up no attempt.
      if (code === undefined)
        throw invalid([issue(['code'], 'required', {}, this.#o.settings.messages)])
      await this.#checkCode(request, code, now, me)
    }
    return request.kind === 'export'
      ? this.#startExport(request, now, me)
      : this.#schedule(request, now, me)
  }

  /**
   * Cancel a request the actor may cancel: their own (as subject or requester), before it runs.
   *
   * @example
   * await service.cancel(ctx.user, '6', false)
   */
  async cancel(user: AuthUser | null, id: string, admin: boolean): Promise<RequestView> {
    const me = admin ? this.#actor(user) : this.#subjectActor(user)
    if (admin) await this.#mayView(user)
    const request = admin ? await this.#adminRequest(id) : await this.#mine(me, id)
    if (
      admin &&
      !(await may(this.#o.policies(), this.#o.settings.adminPolicy, 'cancel', user, {
        request: this.#view(request, true),
      }))
    )
      throw new PrivacyProblem('privacy_forbidden')
    const cancellable: readonly RequestStatus[] = [
      'pending',
      'awaiting_confirmation',
      'scheduled',
      'ready',
    ]
    // An erasure that has started running may already have erased data: it must finish (or be
    // reported failed), never read "cancelled".
    const started = request.kind === 'erasure' && request.runAttempts > 0
    if (!cancellable.includes(request.status) || started)
      throw new PrivacyProblem('privacy_invalid_state', { params: { action: 'cancelled' } })
    const now = this.#o.now()
    const done = await this.#o.store.transition(
      request.id,
      [request.status],
      { status: 'cancelled', finished_at: now, confirm_hash: null, file_key: null },
      sql`${sql.id('run_attempts')} = ${request.runAttempts}`,
    )
    if (!done)
      throw new PrivacyProblem('privacy_invalid_state', { params: { action: 'cancelled' } })
    if (request.fileKey !== undefined) await this.#deleteFile(request.id, request.fileKey)
    await this.#audit('request.cancelled', request, admin ? 'admin' : 'self', me, {
      kind: request.kind,
      from: request.status,
    })
    await this.#changed(request, 'cancelled')
    // The subject hears about an admin stopping their request.
    if (admin && request.userId !== undefined)
      await this.#o.notifier.requestCancelled(request.userId, request.id)
    return this.#view(await this.#reload(request.id), admin)
  }

  /**
   * Check a download link and claim the export (once): the subject only, signature and expiry
   * first, then the atomic single-use claim. Returns the export text; the file is deleted.
   *
   * @example
   * const text = await service.download(ctx, '5', false)
   */
  async download(ctx: HttpContext, id: string, peek: boolean): Promise<string | undefined> {
    const me = this.#subjectActor(ctx.user)
    if (!ID.test(id)) throw new PrivacyProblem('privacy_not_found')
    const now = this.#o.now()
    const verdict = await this.#o
      .signer()
      .verify(ctx.request.url, { purpose: downloadPurpose(id), now })
    if (verdict !== 'valid') throw new PrivacyProblem('privacy_link_invalid')
    const request = await this.#mine(me, id)
    // The subject only: an admin who asked for someone's export can't download it.
    if (request.userType !== me.type || request.userId !== me.id)
      throw new PrivacyProblem('privacy_not_found')
    if (
      request.kind !== 'export' ||
      request.status !== 'ready' ||
      request.fileKey === undefined ||
      (request.expiresAt ?? 0) <= now
    )
      throw new PrivacyProblem('privacy_export_gone')
    // With re-authentication as the export's confirmation, the download asks again: a session
    // taken over after the export was confirmed still can't take the copy.
    if (this.#o.settings.exports.confirmation === 'reauth' && !(await this.#reauthenticated(ctx)))
      throw new PrivacyProblem('privacy_reauth_required')
    if (peek) return undefined
    const claimed = await this.#o.store.transition(
      request.id,
      ['ready'],
      { status: 'downloaded', downloaded_at: now, file_key: null },
      sql`${sql.id('downloaded_at')} IS NULL AND ${sql.id('expires_at')} > ${now}`,
    )
    if (!claimed) throw new PrivacyProblem('privacy_export_gone')
    const tenant = currentTenant()
    try {
      const text = await this.#o.files.read(tenant, request.id, request.fileKey)
      // The export is claimed and its file about to go: a failing audit write must not cost the
      // person their copy, so it is logged instead.
      try {
        await this.#audit('export.downloaded', request, 'self', me, {
          bytes: request.fileBytes ?? 0,
        })
      } catch (error) {
        this.#o.logger.warn('privacy: an audit entry could not be written', {
          request: request.id,
          ...errorFields(error),
        })
      }
      await this.#changed(request, 'downloaded')
      return text
    } catch (error) {
      this.#o.logger.warn('privacy: an export could not be read', {
        request: request.id,
        ...errorFields(error),
      })
      if (error instanceof ExportFileError) throw new PrivacyProblem('privacy_export_gone')
      throw error
    } finally {
      await this.#deleteFile(request.id, request.fileKey)
    }
  }

  /**
   * The consent purposes with the actor's current choices.
   *
   * @example
   * await service.consents(ctx.user)
   */
  async consents(user: AuthUser | null): Promise<ConsentView[]> {
    const me = this.#subjectActor(user)
    const latest = await this.#o.store.latestConsents(me.type, me.id)
    return Object.entries(this.#o.settings.purposes).map(([purpose, settings]) =>
      consentView(purpose, settings, latest.get(purpose)),
    )
  }

  /**
   * Grant or withdraw the actor's consent for a declared purpose (an appended record).
   *
   * @example
   * await service.setConsent(ctx.user, 'newsletter', false)
   */
  async setConsent(user: AuthUser | null, purpose: string, granted: boolean): Promise<ConsentView> {
    const me = this.#subjectActor(user)
    const settings = Object.hasOwn(this.#o.settings.purposes, purpose)
      ? this.#o.settings.purposes[purpose]
      : undefined
    if (settings === undefined) throw new PrivacyProblem('privacy_not_found')
    const record = await this.#o.store.recordConsent(me.type, me.id, {
      purpose,
      granted,
      version: settings.version,
      source: 'self',
      recordedAt: this.#o.now(),
    })
    await this.#o.notifier.consentChanged(
      { userType: me.type, userId: me.id, purpose, granted, version: settings.version },
      currentTenant(),
    )
    return consentView(purpose, settings, record)
  }

  /**
   * Has `user` granted `purpose` in its current version? Only a current grant is `true`; an
   * unknown purpose, a withdrawal, an older wording or no record at all is `false`.
   *
   * @example
   * if (await service.hasConsent(user, 'newsletter')) await send(user)
   */
  async hasConsent(user: AuthUser | ActorRef | null, purpose: string): Promise<boolean> {
    const me = actorOf(user as AuthUser | null)
    if (me === undefined) return false
    const settings = Object.hasOwn(this.#o.settings.purposes, purpose)
      ? this.#o.settings.purposes[purpose]
      : undefined
    if (settings === undefined) return false
    const latest = (await this.#o.store.latestConsents(me.type, me.id)).get(purpose)
    return latest?.granted === true && latest.version === settings.version
  }

  // ---------------------------------------------------------------- admin

  /**
   * A page of the tenant's requests (policy `viewAny`).
   *
   * @example
   * await service.adminList(ctx.user, { status: undefined, cursor: undefined, limit: 25 })
   */
  async adminList(
    user: AuthUser | null,
    filters: {
      readonly status: RequestStatus | undefined
      readonly cursor: string | undefined
      readonly limit: number
    },
  ): Promise<{ readonly data: RequestView[]; readonly next_cursor: string | null }> {
    await this.#mayView(user)
    const page: RequestPage = await this.#o.store.page(filters)
    return {
      data: page.data.map((request) => this.#view(request, true)),
      next_cursor: page.nextCursor,
    }
  }

  /**
   * One of the tenant's requests (policy `viewAny`): its report, never data or a link.
   *
   * @example
   * await service.adminShow(ctx.user, '5')
   */
  async adminShow(user: AuthUser | null, id: string): Promise<RequestView> {
    await this.#mayView(user)
    return this.#view(await this.#adminRequest(id), true)
  }

  /**
   * File a request for a user (policy `create` with `{ kind, userId }`). In a tenant, it reaches
   * only that tenant's sources: a tenant admin never touches a global account.
   *
   * @example
   * await service.adminRequest(ctx, 'export', '42')
   */
  async adminRequest(ctx: HttpContext, kind: RequestKind, userId: string): Promise<RequestView> {
    const me = this.#actor(ctx.user)
    const context: CreateContext = { kind, userId }
    if (!(await may(this.#o.policies(), this.#o.settings.adminPolicy, 'create', ctx.user, context)))
      throw new PrivacyProblem('privacy_forbidden')
    // A code goes to the admin's own address, read from the users table: only for user actors.
    if (this.#confirmation(kind) === 'code' && me.type !== this.#o.settings.users.type)
      throw new PrivacyProblem('privacy_forbidden')
    const subject = { type: this.#o.settings.users.type, id: userId }
    return this.#create(
      ctx,
      kind,
      subject,
      me,
      'admin',
      currentTenant() === undefined ? 'full' : 'tenant',
    )
  }

  // ---------------------------------------------------------------- background work

  /**
   * Build an export (the `privacy.export` job and `privacy:process`). Idempotent: anything but a
   * due `pending` (or a stale `running`) request is left alone.
   *
   * @example
   * await service.runExport('5')
   */
  async runExport(id: string, signal?: AbortSignal): Promise<RunOutcome> {
    const claimed = await this.#claim(id, 'export', 'pending')
    if (typeof claimed === 'string') return claimed
    const request = claimed
    const now = this.#o.now()
    const subject = this.#subjectOf(request)
    if (subject === undefined)
      return this.#fail(request, 'export.failed', { sources: [], error: 'subject_erased' })
    try {
      const tenants = await this.#tenantsFor(request, subject)
      const { text, outcomes } = await buildExport({
        sources: this.#o.registry.list(),
        subject,
        requestId: request.id,
        tenants,
        includeGlobal: request.scope === 'full',
        now,
        timeoutMs: this.#o.settings.exports.sourceTimeoutSeconds * 1000,
        maxBytes: this.#o.settings.exports.maxBytes,
        ...(signal === undefined ? {} : { signal }),
      })
      const tenant = currentTenant()
      const file = await this.#o.files.write(tenant, request.id, text)
      const report: RequestReport = { sources: outcomes }
      // Only while the subject still exists here: an erasure that completed meanwhile cleared
      // `user_id`, and a fresh copy of half-erased data must not appear after it.
      const ready = await this.#o.store.transition(
        request.id,
        ['running'],
        {
          status: 'ready',
          file_key: file.key,
          file_bytes: file.bytes,
          expires_at: now + this.#o.settings.exports.keepHours * HOUR,
          finished_at: now,
          report: JSON.stringify(report),
        },
        sql`${sql.id('user_id')} IS NOT NULL AND ${this.#stillMine(request)}`,
      )
      if (!ready) {
        // Cancelled, erased or taken over meanwhile: never leave an orphaned file behind.
        await this.#deleteFile(request.id, file.key)
        return 'skipped'
      }
      await this.#audit('export.completed', request, 'system', undefined, {
        sources: outcomes,
        bytes: file.bytes,
      })
      if (request.userId !== undefined)
        await this.#o.notifier.exportReady(request.userId, request.id)
      await this.#changed(request, 'ready')
      return 'done'
    } catch (error) {
      const report: RequestReport =
        error instanceof ExportFailure
          ? { sources: error.outcomes, error: error.code }
          : { sources: [], error: errorCode(error) }
      this.#o.logger.warn('privacy: an export failed', {
        request: request.id,
        ...errorFields(error),
      })
      return this.#retryOrFail(request, 'export.failed', report)
    }
  }

  /**
   * Run a due erasure (the `privacy.erase` job and `privacy:process`). Idempotent: anything but a
   * due `scheduled` (or a stale `running`) request is left alone; a partial erasure is reported
   * and retried, never called complete.
   *
   * @example
   * await service.runErasure('6')
   */
  async runErasure(id: string): Promise<RunOutcome> {
    const claimed = await this.#claim(id, 'erasure', 'scheduled')
    if (typeof claimed === 'string') return claimed
    const request = claimed
    const subject = this.#subjectOf(request)
    if (subject === undefined) {
      const done = await this.#o.store.transition(
        request.id,
        ['running'],
        { status: 'completed', finished_at: this.#o.now() },
        this.#stillMine(request),
      )
      return done ? 'done' : 'skipped'
    }
    let outcomes: SourceOutcome[]
    let tenants: readonly string[]
    try {
      tenants = await this.#tenantsFor(request, subject)
      outcomes = await eraseAll({
        sources: this.#o.registry.list(),
        subject,
        requestId: request.id,
        tenants,
        includeGlobal: request.scope === 'full',
        now: this.#o.now(),
        timeoutMs: this.#o.settings.exports.sourceTimeoutSeconds * 1000,
        transaction: (work) => this.#o.store.transaction(work),
      })
    } catch (error) {
      this.#o.logger.warn('privacy: an erasure could not run', {
        request: request.id,
        ...errorFields(error),
      })
      return this.#retryOrFail(request, 'erasure.failed', { sources: [], error: errorCode(error) })
    }
    const failed = outcomes.filter((outcome) => outcome.status === 'failed')
    if (failed.length > 0) {
      this.#o.logger.warn('privacy: an erasure was partial', {
        request: request.id,
        failed: failed.map((outcome) => outcome.name).join(','),
      })
      return this.#retryOrFail(request, 'erasure.failed', {
        sources: outcomes,
        error: 'partial_erasure',
      })
    }
    const now = this.#o.now()
    // The aftermath first (idempotent): if it fails, the run is retried like a failed source,
    // instead of a "completed" erasure leaving exports and ids behind.
    try {
      await this.#afterErasure(subject, tenants, now, request.id)
    } catch (error) {
      this.#o.logger.warn('privacy: the cleanup after an erasure failed', {
        request: request.id,
        ...errorFields(error),
      })
      return this.#retryOrFail(request, 'erasure.failed', {
        sources: outcomes,
        error: 'cleanup_failed',
      })
    }
    // Only the run that still holds the request completes it (a stale run that was taken over
    // must not write "completed" over the other run's outcome).
    const completed = await this.#o.store.transition(
      request.id,
      ['running'],
      {
        status: 'completed',
        finished_at: now,
        report: JSON.stringify({ sources: outcomes } satisfies RequestReport),
        // The erasure's own row forgets the subject last, in the same step that completes it.
        user_id: null,
        ...(request.requestedBy === 'self' ? { requester_id: null } : {}),
      },
      this.#stillMine(request),
    )
    if (!completed) return 'skipped'
    await this.#audit('erasure.completed', request, 'system', undefined, { sources: outcomes })
    await this.#changed(request, 'completed')
    return 'done'
  }

  /**
   * Run what is due in the current tenant (or without tenancy): pending exports and scheduled
   * erasures, including ones whose worker went quiet. `privacy:process` calls it.
   *
   * @example
   * await service.processDue()
   */
  async processDue(): Promise<{ readonly exports: number; readonly erasures: number }> {
    const now = this.#o.now()
    let exports = 0
    let erasures = 0
    const candidates = [
      ...(await this.#o.store.page({ status: 'pending', cursor: undefined, limit: 100 })).data,
      ...(await this.#o.store.due(['scheduled'], 'scheduled_for', now, 100)),
      ...(await this.#o.store.due(['running'], 'started_at', now - STALE_MS, 100)),
    ]
    const seen = new Set<string>()
    for (const request of candidates) {
      if (seen.has(request.id)) continue
      seen.add(request.id)
      if (request.kind === 'export') {
        if ((await this.runExport(request.id)) === 'done') exports += 1
      } else if ((await this.runErasure(request.id)) === 'done') erasures += 1
    }
    return { exports, erasures }
  }

  /**
   * Retention in the current tenant (or without tenancy): each source's rule, expired exports and
   * codes, and old finished requests. `privacy:prune` calls it.
   *
   * @example
   * await service.prune(undefined)
   */
  async prune(tenant: string | undefined): Promise<PruneCounts> {
    const now = this.#o.now()
    const sources: Record<string, number> = {}
    for (const source of this.#o.registry.list()) {
      const rule = source.retention
      if (rule === undefined) continue
      // Global sources hold everyone's rows: prune them once, in the run without a tenant; in a
      // tenancy app that run prunes only them (tenant sources need --tenant).
      if (source.scope === 'global' && tenant !== undefined) continue
      if (source.scope === 'tenant' && tenant === undefined && this.#o.tenancy === true) continue
      const override = this.#o.settings.retention.sources[source.name]
      const days = override === undefined ? rule.days : override
      if (days === null) continue
      try {
        sources[source.name] = await rule.prune(now - days * 24 * HOUR, { tenantId: tenant, now })
      } catch (error) {
        this.#o.logger.warn('privacy: a retention rule failed', {
          source: source.name,
          ...errorFields(error),
        })
      }
    }
    // The package's own tables are per tenant in a tenancy app: only a named tenant's run has them.
    if (tenant === undefined && this.#o.tenancy === true)
      return { sources, exportsExpired: 0, codesExpired: 0, requests: 0 }
    let exportsExpired = 0
    for (const request of await this.#o.store.due(['ready'], 'expires_at', now, 500)) {
      const done = await this.#o.store.transition(request.id, ['ready'], {
        status: 'expired',
        file_key: null,
        finished_at: now,
      })
      if (!done) continue
      exportsExpired += 1
      if (request.fileKey !== undefined) await this.#deleteFile(request.id, request.fileKey)
      await this.#audit('export.expired', request, 'system', undefined, {})
    }
    let codesExpired = 0
    for (const request of await this.#o.store.due(
      ['awaiting_confirmation'],
      'confirm_expires_at',
      now,
      500,
    )) {
      const done = await this.#o.store.transition(request.id, ['awaiting_confirmation'], {
        status: 'cancelled',
        confirm_hash: null,
        finished_at: now,
      })
      if (!done) continue
      codesExpired += 1
      await this.#audit('request.cancelled', request, 'system', undefined, {
        reason: 'code_expired',
      })
    }
    const requests = await this.#o.store.pruneFinished(
      now - this.#o.settings.retention.requestsDays * 24 * HOUR,
    )
    return { sources, exportsExpired, codesExpired, requests }
  }

  /**
   * Verify the current tenant's audit chain.
   *
   * @example
   * const result = await service.verifyAudit()
   */
  verifyAudit(): ReturnType<AuditChain['verify']> {
    return this.#o.audit.verify()
  }

  // ---------------------------------------------------------------- internals

  async #create(
    ctx: HttpContext,
    kind: RequestKind,
    subject: ActorRef,
    requester: ActorRef,
    by: 'self' | 'admin',
    scope: 'full' | 'tenant',
  ): Promise<RequestView> {
    const open = await this.#o.store.openOf(subject.type, subject.id, kind)
    if (open !== undefined)
      throw new PrivacyProblem('privacy_request_open', { params: { id: open.id } })
    const mode = this.#confirmation(kind)
    // Re-authentication is checked before anything is written.
    if (mode === 'reauth' && !(await this.#reauthenticated(ctx)))
      throw new PrivacyProblem('privacy_reauth_required')
    const now = this.#o.now()
    const request = await this.#o.store.create({
      kind,
      status: kind === 'export' && mode !== 'code' ? 'pending' : 'awaiting_confirmation',
      userType: subject.type,
      userId: subject.id,
      subjectRef: this.#o.refs.of(subject.type, subject.id),
      requestedBy: by,
      requesterType: requester.type,
      requesterId: requester.id,
      scope,
      requestedAt: now,
    })
    // Two requests filed at once: the older one stands, this one is withdrawn (no unique index
    // can say "one open request" on every engine).
    const first = (await this.#o.store.openList(subject.type, subject.id, kind))[0]
    if (first !== undefined && first.id !== request.id) {
      await this.#o.store.transition(request.id, [request.status], {
        status: 'cancelled',
        finished_at: now,
      })
      throw new PrivacyProblem('privacy_request_open', { params: { id: first.id } })
    }
    await this.#audit('request.created', request, by, requester, { kind, scope })
    if (mode === 'code') {
      await this.#sendCode(request, requester, by, now)
      return this.#view(await this.#reload(request.id), by === 'admin')
    }
    if (kind === 'erasure') return this.#schedule(request, now, requester)
    await this.#dispatch('export', request.id, 0)
    return this.#view(await this.#reload(request.id), by === 'admin')
  }

  /** How requests of `kind` are confirmed. */
  #confirmation(kind: RequestKind): 'code' | 'reauth' | 'none' {
    return kind === 'export'
      ? this.#o.settings.exports.confirmation
      : this.#o.settings.erasure.confirmation
  }

  /** A confirmed export: it becomes pending and its job is queued. */
  async #startExport(request: StoredRequest, now: number, actor: ActorRef): Promise<RequestView> {
    const done = await this.#o.store.transition(request.id, ['awaiting_confirmation'], {
      status: 'pending',
      confirm_hash: null,
      confirmed_at: now,
    })
    if (!done)
      throw new PrivacyProblem('privacy_invalid_state', { params: { action: 'confirmed' } })
    await this.#audit('request.confirmed', request, request.requestedBy, actor, { kind: 'export' })
    await this.#dispatch('export', request.id, 0)
    return this.#view(await this.#reload(request.id), request.requestedBy === 'admin')
  }

  async #sendCode(
    request: StoredRequest,
    to: ActorRef,
    by: 'self' | 'admin',
    now: number,
  ): Promise<void> {
    const settings = this.#o.settings
    const code = newCode()
    await this.#o.store.transition(request.id, ['awaiting_confirmation'], {
      confirm_hash: codeHash(this.#o.refs.codeKey, request.id, code),
      confirm_expires_at: now + settings.erasure.codeMinutes * 60_000,
      confirm_attempts: 0,
    })
    try {
      const address = await this.#emailOf(to)
      const manager = this.#o.mailer()
      if (address === undefined || manager === undefined) throw new Error('no mail route')
      const who =
        by === 'self'
          ? formatMessage('privacy.mail.confirm.who_self', {}, settings.messages)
          : formatMessage(
              'privacy.mail.confirm.who_admin',
              { id: request.userId ?? '' },
              settings.messages,
            )
      const mail = new ErasureCodeMail(
        code,
        settings.erasure.codeMinutes,
        who,
        settings.messages,
        request.kind,
      )
      const mailer =
        settings.erasure.mailer === undefined ? manager : manager.mailer(settings.erasure.mailer)
      await mailer.to(address).send(mail)
    } catch (error) {
      // Without the mail nobody can confirm: cancel, and say so (fail closed, nothing dangles).
      this.#o.logger.warn('privacy: the confirmation mail could not be sent', {
        request: request.id,
        ...errorFields(error),
      })
      await this.#o.store.transition(request.id, ['awaiting_confirmation'], {
        status: 'cancelled',
        confirm_hash: null,
        finished_at: now,
      })
      await this.#audit('request.cancelled', request, 'system', undefined, {
        reason: 'mail_failed',
      })
      throw new PrivacyProblem('privacy_unavailable')
    }
  }

  async #checkCode(
    request: StoredRequest,
    code: unknown,
    now: number,
    me: ActorRef,
  ): Promise<void> {
    const max = this.#o.settings.erasure.maxAttempts
    const expired = (request.confirmExpiresAt ?? 0) <= now || request.confirmHash === undefined
    const right =
      !expired &&
      typeof code === 'string' &&
      request.confirmHash !== undefined &&
      codeMatches(this.#o.refs.codeKey, request.id, code, request.confirmHash)
    if (right) return
    // Every wrong try counts, even in parallel (an atomic increment); the last allowed one, or
    // any try after expiry, cancels the request.
    const cancelled = expired
      ? await this.#o.store.transition(request.id, ['awaiting_confirmation'], {
          status: 'cancelled',
          confirm_hash: null,
          finished_at: now,
        })
      : await this.#o.store.countWrongCode(request.id, max, now)
    if (cancelled)
      await this.#audit('request.cancelled', request, 'system', me, {
        reason: expired ? 'code_expired' : 'too_many_attempts',
      })
    throw new PrivacyProblem('privacy_confirmation_failed')
  }

  async #schedule(request: StoredRequest, now: number, actor: ActorRef): Promise<RequestView> {
    const cooling = this.#o.settings.erasure.coolingOffHours
    const scheduledFor = now + cooling * HOUR
    const done = await this.#o.store.transition(request.id, ['awaiting_confirmation'], {
      status: 'scheduled',
      confirm_hash: null,
      confirmed_at: now,
      scheduled_for: scheduledFor,
    })
    if (!done)
      throw new PrivacyProblem('privacy_invalid_state', { params: { action: 'confirmed' } })
    await this.#audit('request.confirmed', request, request.requestedBy, actor, {
      cooling_off_hours: cooling,
    })
    await this.#dispatch('erase', request.id, cooling * 3_600)
    if (request.userId !== undefined)
      await this.#o.notifier.erasureScheduled(request.userId, request.id, scheduledFor)
    await this.#changed(request, 'scheduled')
    return this.#view(await this.#reload(request.id), request.requestedBy === 'admin')
  }

  /**
   * After an erasure, in each tenant it reached: cancel the subject's open exports and delete
   * their files (a copy of the data must not outlive its erasure), then clear the subject's id
   * from their privacy requests (only the pseudonym stays).
   */
  async #afterErasure(
    subject: PrivacySubject,
    tenants: readonly string[],
    now: number,
    requestId: string,
  ): Promise<void> {
    const places: readonly (string | undefined)[] = tenants.length === 0 ? [undefined] : tenants
    for (const tenant of places) {
      const work = async (): Promise<void> => {
        for (const open of await this.#o.store.openList(subject.type, subject.id, 'export')) {
          const done = await this.#o.store.transition(open.id, [open.status], {
            status: 'cancelled',
            finished_at: now,
            confirm_hash: null,
            file_key: null,
          })
          if (!done) continue
          if (open.fileKey !== undefined) await this.#deleteFile(open.id, open.fileKey)
          await this.#audit('request.cancelled', open, 'system', undefined, { reason: 'erased' })
        }
        await this.#o.store.forgetUser(subject.type, subject.id, requestId)
      }
      if (tenant === undefined || tenant === currentTenant()) await work()
      else await runWithTenant(tenant, work)
    }
  }

  /** Claim a due request for work; a string says why not. */
  async #claim(
    id: string,
    kind: RequestKind,
    waiting: 'pending' | 'scheduled',
  ): Promise<StoredRequest | 'not_due' | 'skipped'> {
    if (!ID.test(id)) return 'skipped'
    const request = await this.#o.store.find(id)
    if (request === undefined || request.kind !== kind) return 'skipped'
    const now = this.#o.now()
    const due = sql`(${sql.id('scheduled_for')} IS NULL OR ${sql.id('scheduled_for')} <= ${now})`
    if (request.status === waiting && (request.scheduledFor ?? 0) > now) return 'not_due'
    const changes = {
      status: 'running' as const,
      started_at: now,
      run_attempts: request.runAttempts + 1,
    }
    const fresh = await this.#o.store.transition(id, [waiting], changes, due)
    // A worker that went quiet: its run may be taken over (the work is idempotent).
    const taken =
      fresh ||
      (await this.#o.store.transition(
        id,
        ['running'],
        changes,
        sql`${sql.id('started_at')} < ${now - STALE_MS}`,
      ))
    if (!taken) return 'skipped'
    return { ...request, status: 'running', runAttempts: request.runAttempts + 1, startedAt: now }
  }

  async #retryOrFail(
    request: StoredRequest,
    event: 'export.failed' | 'erasure.failed',
    report: RequestReport,
  ): Promise<RunOutcome> {
    const now = this.#o.now()
    if (request.runAttempts < MAX_RUNS) {
      const delay = 5 * 60 * request.runAttempts
      const back = await this.#o.store.transition(
        request.id,
        ['running'],
        {
          status: request.kind === 'export' ? 'pending' : 'scheduled',
          scheduled_for: now + delay * 1000,
          report: JSON.stringify(report),
        },
        this.#stillMine(request),
      )
      if (back)
        await this.#dispatch(request.kind === 'export' ? 'export' : 'erase', request.id, delay)
      return 'retry'
    }
    return this.#fail(request, event, report)
  }

  async #fail(
    request: StoredRequest,
    event: 'export.failed' | 'erasure.failed',
    report: RequestReport,
  ): Promise<RunOutcome> {
    const failed = await this.#o.store.transition(
      request.id,
      ['running'],
      { status: 'failed', finished_at: this.#o.now(), report: JSON.stringify(report) },
      this.#stillMine(request),
    )
    if (!failed) return 'skipped'
    await this.#audit(event, request, 'system', undefined, {
      sources: report.sources,
      error: report.error ?? null,
    })
    await this.#changed(request, 'failed')
    return 'failed'
  }

  /** The condition that this run still holds the request (no takeover happened since). */
  #stillMine(request: StoredRequest): ReturnType<typeof sql> {
    return sql`${sql.id('started_at')} = ${request.startedAt ?? 0}`
  }

  async #dispatch(job: 'export' | 'erase', id: string, delaySeconds: number): Promise<void> {
    try {
      await (job === 'export'
        ? this.#o.jobs.export(id, delaySeconds)
        : this.#o.jobs.erase(id, delaySeconds))
    } catch (error) {
      // The request stays due; `privacy:process` picks it up.
      this.#o.logger.warn('privacy: a job could not be queued', {
        request: id,
        job,
        ...errorFields(error),
      })
    }
  }

  async #tenantsFor(request: StoredRequest, subject: PrivacySubject): Promise<readonly string[]> {
    const tenant = currentTenant()
    const resolver = this.#o.tenants()
    // Only the subject's own (or a tenant-less) request may reach their other tenants.
    if (request.scope !== 'full' || resolver === undefined)
      return tenant === undefined ? [] : [tenant]
    const list = await resolver.tenantsOf({ type: subject.type, id: subject.id })
    const all = new Set(list.filter((id) => typeof id === 'string' && id.length > 0))
    if (tenant !== undefined) all.add(tenant)
    return [...all]
  }

  #subjectOf(request: StoredRequest): PrivacySubject | undefined {
    if (request.userId === undefined) return undefined
    return { type: request.userType, id: request.userId, ref: request.subjectRef }
  }

  async #emailOf(actor: ActorRef): Promise<string | undefined> {
    const users = this.#o.settings.users
    const row = await rowModel(users.table).query().where('id', actor.id).first()
    const email = row?.[users.emailColumn]
    return typeof email === 'string' && isValidAddress(email) ? email : undefined
  }

  async #reauthenticated(ctx: HttpContext): Promise<boolean> {
    const check = this.#o.reauth()
    if (check === undefined) return false
    try {
      return (await check.recentlyAuthenticated(ctx)) === true
    } catch {
      return false
    }
  }

  async #mine(me: ActorRef, id: string): Promise<StoredRequest> {
    if (!ID.test(id)) throw new PrivacyProblem('privacy_not_found')
    const request = await this.#o.store.find(id)
    const subjectIsMe = request?.userType === me.type && request.userId === me.id
    const iAsked =
      request?.requestedBy === 'self' &&
      request.requesterType === me.type &&
      request.requesterId === me.id
    if (request === undefined || !(subjectIsMe || iAsked))
      throw new PrivacyProblem('privacy_not_found')
    return request
  }

  async #adminRequest(id: string): Promise<StoredRequest> {
    if (!ID.test(id)) throw new PrivacyProblem('privacy_not_found')
    const request = await this.#o.store.find(id)
    if (request === undefined) throw new PrivacyProblem('privacy_not_found')
    return request
  }

  async #mayView(user: AuthUser | null): Promise<void> {
    if (!(await may(this.#o.policies(), this.#o.settings.adminPolicy, 'viewAny', user, {})))
      throw new PrivacyProblem('privacy_forbidden')
  }

  #mayCreate(user: AuthUser | null, request: StoredRequest): Promise<boolean> {
    return may(this.#o.policies(), this.#o.settings.adminPolicy, 'create', user, {
      kind: request.kind,
      userId: request.userId ?? '',
    } satisfies CreateContext)
  }

  async #reload(id: string): Promise<StoredRequest> {
    const request = await this.#o.store.find(id)
    if (request === undefined) throw new PrivacyProblem('privacy_not_found')
    return request
  }

  async #deleteFile(id: string, key: string): Promise<void> {
    try {
      await this.#o.files.delete(currentTenant(), id, key)
    } catch (error) {
      this.#o.logger.warn('privacy: an export file could not be deleted', {
        request: id,
        ...errorFields(error),
      })
    }
  }

  async #audit(
    event: AuditEntry['event'],
    request: StoredRequest,
    kind: 'self' | 'admin' | 'system',
    actor: ActorRef | undefined,
    details: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    await this.#o.audit.append({
      event,
      requestId: request.id,
      subjectRef: request.subjectRef,
      actorKind: kind,
      actorRef: actor === undefined ? undefined : this.#o.refs.of(actor.type, actor.id),
      details,
    })
  }

  async #changed(request: StoredRequest, status: RequestStatus): Promise<void> {
    await this.#o.notifier.requestChanged(
      { requestId: request.id, kind: request.kind, status },
      currentTenant(),
    )
  }

  #downloadUrl(request: StoredRequest, me: ActorRef): string | undefined {
    const now = this.#o.now()
    if (
      request.kind !== 'export' ||
      request.status !== 'ready' ||
      request.userType !== me.type ||
      request.userId !== me.id ||
      (request.expiresAt ?? 0) <= now
    )
      return undefined
    const expiresAt = Math.min(
      now + this.#o.settings.exports.linkMinutes * 60_000,
      request.expiresAt ?? now,
    )
    return this.#o.signer().sign(`${this.#o.settings.path}/requests/${request.id}/download`, {
      purpose: downloadPurpose(request.id),
      expiresAt,
    })
  }

  #view(request: StoredRequest, admin: boolean, downloadUrl?: string): RequestView {
    return {
      id: request.id,
      kind: request.kind,
      status: request.status,
      requested_by: request.requestedBy,
      requested_at: new Date(request.requestedAt).toISOString(),
      confirmed_at: iso(request.confirmedAt),
      scheduled_for: iso(request.scheduledFor),
      finished_at: iso(request.finishedAt),
      expires_at: request.kind === 'export' ? iso(request.expiresAt) : null,
      downloaded_at: iso(request.downloadedAt),
      report: request.report ?? null,
      ...(downloadUrl === undefined ? {} : { download_url: downloadUrl }),
      ...(admin ? { user: { type: request.userType, id: request.userId ?? null } } : {}),
    }
  }

  /** The signed-in actor, as a data subject (only the configured user type files requests). */
  #subjectActor(user: AuthUser | null): ActorRef {
    const me = this.#actor(user)
    if (me.type !== this.#o.settings.users.type) throw new PrivacyProblem('privacy_forbidden')
    return me
  }

  #actor(user: AuthUser | null): ActorRef {
    const me = actorOf(user)
    if (me === undefined) throw new PrivacyProblem('privacy_unauthenticated')
    return me
  }
}

/**
 * The signer purpose of a request's download link: a link signed for one request never opens
 * another.
 *
 * @example
 * downloadPurpose('5') // 'privacy:download:5'
 */
export function downloadPurpose(id: string): string {
  return `privacy:download:${id}`
}

/**
 * The reader as an actor reference: its `type` (default `user`) and `id`; `undefined` when it
 * has no usable id or an unusable type (treated as signed out: fail closed).
 *
 * @example
 * actorOf({ id: '7', type: 'user', roles: [], attrs: {} }) // { type: 'user', id: '7' }
 */
export function actorOf(user: AuthUser | null): ActorRef | undefined {
  if (user === null || typeof user !== 'object') return undefined
  const { id, type } = user as { readonly id?: unknown; readonly type?: unknown }
  const key = typeof id === 'number' && Number.isSafeInteger(id) ? String(id) : id
  if (typeof key !== 'string' || !ACTOR_ID.test(key)) return undefined
  if (type === undefined) return { type: 'user', id: key }
  if (typeof type !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(type)) return undefined
  return { type, id: key }
}

function consentView(
  purpose: string,
  settings: PurposeSettings,
  record:
    | { readonly granted: boolean; readonly version: string; readonly recordedAt: number }
    | undefined,
): ConsentView {
  const current = record !== undefined && record.version === settings.version
  return {
    purpose,
    description: settings.description,
    version: settings.version,
    granted: current && record.granted,
    current,
    recorded_at: record === undefined ? null : new Date(record.recordedAt).toISOString(),
    recorded_version: record?.version ?? null,
  }
}

function errorCode(error: unknown): string {
  const fields = errorFields(error)
  return fields.code ?? fields.error
}

function iso(value: number | undefined): string | null {
  return value === undefined ? null : new Date(value).toISOString()
}
