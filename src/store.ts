/**
 * The `privacy_requests` and `privacy_consents` tables.
 *
 * Reads and inserts go through the framework's ORM, so in a tenancy app the tenant scope applies
 * on every engine and PostgreSQL's row-level security sees the tenant (ADR-0007). **Updates are
 * direct statements** (`orm.ts`): a state change must be a conditional, atomic step (`UPDATE …
 * WHERE id = ? AND status = ?`: a redelivered job or two clicks can't both win), the ORM has no
 * such update on 0.4.2, and ORM updates would put the confirmation-code hash into model events.
 * Each statement names its tenant and runs with the tenant set for the transaction.
 *
 * Times are epoch milliseconds (`BIGINT`) from the app's clock; ids are auto-increment.
 *
 * @module
 */
import {
  type Connection,
  currentTenant,
  type SqlFragment,
  sql,
} from '@strutvane/framework/database'
import {
  jsonValue,
  type ModelRow,
  numberValue,
  type RowModel,
  type RowQuery,
  requireTenantColumn,
  rowModel,
  runStatement,
  tenantCondition,
  textValue,
} from './orm.ts'

/** The requests table. */
export const REQUESTS_TABLE = 'privacy_requests'

/** The consents table. */
export const CONSENTS_TABLE = 'privacy_consents'

/** The kinds of request. */
export const REQUEST_KINDS = ['export', 'erasure'] as const

/**
 * What a request asks for.
 *
 * @example
 * const kind: RequestKind = 'erasure'
 */
export type RequestKind = (typeof REQUEST_KINDS)[number]

/** Every status a request can have (RFC §4, §5). */
export const REQUEST_STATUSES = [
  'pending',
  'running',
  'ready',
  'downloaded',
  'expired',
  'awaiting_confirmation',
  'scheduled',
  'completed',
  'failed',
  'cancelled',
] as const

/**
 * A request's status.
 *
 * @example
 * const status: RequestStatus = 'scheduled'
 */
export type RequestStatus = (typeof REQUEST_STATUSES)[number]

/** Statuses in which a request is still open (one open request per kind and user). */
export const OPEN_STATUSES: readonly RequestStatus[] = Object.freeze([
  'pending',
  'running',
  'ready',
  'awaiting_confirmation',
  'scheduled',
])

/**
 * One source's outcome, as reports keep it: names, strategies, statuses, counts and error codes
 * only, never data.
 *
 * @example
 * const outcome: SourceOutcome = { name: 'comments', status: 'erased', strategy: 'anonymise', count: 3 }
 */
export interface SourceOutcome {
  readonly name: string
  readonly status: 'exported' | 'retained' | 'erased' | 'skipped' | 'failed'
  readonly strategy?: string
  readonly count?: number
  /** For `failed`: the error's name and code, never its message. */
  readonly error?: string
  /** For `retained`: the source's stated reason. */
  readonly reason?: string
}

/**
 * A request's report.
 *
 * @example
 * const report: RequestReport = { sources: [], error: 'export_too_large' }
 */
export interface RequestReport {
  readonly sources: readonly SourceOutcome[]
  /** The reason the request failed, as a code. */
  readonly error?: string
}

/**
 * A stored request.
 *
 * @example
 * const request: StoredRequest = await store.find('5')
 */
export interface StoredRequest {
  readonly id: string
  readonly kind: RequestKind
  readonly status: RequestStatus
  readonly userType: string
  /** The subject's id; cleared once their erasure completed (only `subjectRef` stays). */
  readonly userId: string | undefined
  readonly subjectRef: string
  readonly requestedBy: 'self' | 'admin'
  readonly requesterType: string | undefined
  readonly requesterId: string | undefined
  /** `full`: global sources run too; `tenant`: only the tenant's (a tenant admin's request). */
  readonly scope: 'full' | 'tenant'
  readonly confirmHash: string | undefined
  readonly confirmExpiresAt: number | undefined
  readonly confirmAttempts: number
  /** How many times the job (or `privacy:process`) has started running it. */
  readonly runAttempts: number
  readonly requestedAt: number
  readonly confirmedAt: number | undefined
  readonly scheduledFor: number | undefined
  readonly startedAt: number | undefined
  readonly finishedAt: number | undefined
  readonly expiresAt: number | undefined
  readonly fileKey: string | undefined
  readonly fileBytes: number | undefined
  readonly downloadedAt: number | undefined
  readonly report: RequestReport | undefined
}

/**
 * A new request.
 *
 * @example
 * const input: NewRequest = { kind: 'export', status: 'pending', userType: 'user', userId: '7', subjectRef: 'p1_…', requestedBy: 'self', requesterType: 'user', requesterId: '7', scope: 'full', requestedAt: Date.now() }
 */
export interface NewRequest {
  readonly kind: RequestKind
  readonly status: RequestStatus
  readonly userType: string
  readonly userId: string
  readonly subjectRef: string
  readonly requestedBy: 'self' | 'admin'
  readonly requesterType: string
  readonly requesterId: string
  readonly scope: 'full' | 'tenant'
  readonly requestedAt: number
}

/** Columns a state change may set. */
export interface RequestChanges {
  readonly status?: RequestStatus
  readonly user_id?: null
  readonly requester_id?: null
  readonly confirm_hash?: string | null
  readonly confirm_expires_at?: number | null
  readonly confirm_attempts?: number
  readonly run_attempts?: number
  readonly confirmed_at?: number | null
  readonly scheduled_for?: number | null
  readonly started_at?: number | null
  readonly finished_at?: number | null
  readonly expires_at?: number | null
  readonly file_key?: string | null
  readonly file_bytes?: number | null
  readonly downloaded_at?: number | null
  readonly report?: string | null
}

/**
 * A page of requests, newest first.
 *
 * @example
 * const page: RequestPage = { data: [], nextCursor: null }
 */
export interface RequestPage {
  readonly data: readonly StoredRequest[]
  readonly nextCursor: string | null
}

/**
 * One consent record (append-only history).
 *
 * @example
 * const record: ConsentRecord = { id: '1', purpose: 'newsletter', granted: true, version: '1', source: 'self', recordedAt: 0 }
 */
export interface ConsentRecord {
  readonly id: string
  readonly purpose: string
  readonly granted: boolean
  readonly version: string
  readonly source: 'self' | 'admin'
  readonly recordedAt: number
}

/**
 * Options for {@link PrivacyStore}.
 *
 * @example
 * new PrivacyStore({ tenant: () => currentTenant() })
 */
export interface PrivacyStoreOptions {
  readonly tenant?: () => string | undefined
  /** Tenancy is on: the tables must carry the tenant column (checked on first use). */
  readonly tenancy?: boolean
}

/**
 * The store over both tables (see the module docs).
 *
 * @example
 * const store = new PrivacyStore()
 * await store.find('5')
 */
export class PrivacyStore {
  #requests: RowModel | undefined
  #consents: RowModel | undefined
  readonly #tenant: () => string | undefined
  readonly #tenancy: boolean

  constructor(options: PrivacyStoreOptions = {}) {
    this.#tenant = options.tenant ?? (() => currentTenant())
    this.#tenancy = options.tenancy ?? false
  }

  get #requestModel(): RowModel {
    this.#requests ??= requireTenantColumn(rowModel(REQUESTS_TABLE), this.#tenancy)
    return this.#requests
  }

  get #consentModel(): RowModel {
    this.#consents ??= requireTenantColumn(rowModel(CONSENTS_TABLE), this.#tenancy)
    return this.#consents
  }

  /**
   * Insert a request (the ORM fills the tenant column).
   *
   * @example
   * await store.create(input)
   */
  async create(input: NewRequest): Promise<StoredRequest> {
    const row = await this.#requestModel.forceCreate({
      kind: input.kind,
      status: input.status,
      user_type: input.userType,
      user_id: input.userId,
      subject_ref: input.subjectRef,
      requested_by: input.requestedBy,
      requester_type: input.requesterType,
      requester_id: input.requesterId,
      scope: input.scope,
      confirm_hash: null,
      confirm_expires_at: null,
      confirm_attempts: 0,
      run_attempts: 0,
      requested_at: input.requestedAt,
      confirmed_at: null,
      scheduled_for: null,
      started_at: null,
      finished_at: null,
      expires_at: null,
      file_key: null,
      file_bytes: null,
      downloaded_at: null,
      report: null,
    })
    return toRequest(row)
  }

  /**
   * One request of the current tenant, or `undefined`.
   *
   * @example
   * await store.find('5')
   */
  async find(id: string): Promise<StoredRequest | undefined> {
    const row = await this.#requestModel.query().where('id', Number(id)).first()
    return row === undefined ? undefined : toRequest(row)
  }

  /**
   * The open request of `kind` for a user, if any.
   *
   * @example
   * await store.openOf('user', '7', 'export')
   */
  async openOf(
    userType: string,
    userId: string,
    kind: RequestKind,
  ): Promise<StoredRequest | undefined> {
    const row = await this.#requestModel
      .query()
      .where('user_type', userType)
      .where('user_id', userId)
      .where('kind', kind)
      .whereIn('status', OPEN_STATUSES)
      .orderBy('id', 'desc')
      .first()
    return row === undefined ? undefined : toRequest(row)
  }

  /**
   * A user's open requests of `kind` (or every kind), oldest first.
   *
   * @example
   * await store.openList('user', '7', 'export')
   */
  async openList(userType: string, userId: string, kind?: RequestKind): Promise<StoredRequest[]> {
    let query = this.#requestModel
      .query()
      .where('user_type', userType)
      .where('user_id', userId)
      .whereIn('status', OPEN_STATUSES)
    if (kind !== undefined) query = query.where('kind', kind)
    const rows = await query.orderBy('id', 'asc').limit(100).get()
    return rows.map(toRequest)
  }

  /**
   * Count one wrong confirmation code, atomically (`confirm_attempts + 1`, so parallel wrong
   * guesses each count), and cancel the request once `max` is reached. `true` when this call
   * cancelled it.
   *
   * @example
   * await store.countWrongCode('6', 5, Date.now())
   */
  async countWrongCode(id: string, max: number, now: number): Promise<boolean> {
    const model = this.#requestModel
    const tenant = tenantCondition(model, this.#tenant())
    const key = sql`${tenant.where}${sql.id('id')} = ${Number(id)} AND ${sql.id('status')} = ${'awaiting_confirmation'}`
    await runStatement(
      model,
      'privacy: count a wrong confirmation code',
      sql`UPDATE ${sql.id(REQUESTS_TABLE)} SET ${sql.id('confirm_attempts')} = ${sql.id('confirm_attempts')} + 1 WHERE ${key}`,
      tenant.options,
    )
    const cancelled = await runStatement(
      model,
      'privacy: cancel after too many wrong codes',
      sql`UPDATE ${sql.id(REQUESTS_TABLE)} SET ${sql.id('status')} = ${'cancelled'}, ${sql.id('confirm_hash')} = ${null}, ${sql.id('finished_at')} = ${now} WHERE ${key} AND ${sql.id('confirm_attempts')} >= ${max}`,
      tenant.options,
    )
    return cancelled.rowsAffected === 1
  }

  /**
   * A user's requests, newest first (at most `limit`).
   *
   * @example
   * await store.forUser('user', '7', 50)
   */
  async forUser(userType: string, userId: string, limit: number): Promise<StoredRequest[]> {
    const rows = await this.#requestModel
      .query()
      .where('user_type', userType)
      .where('user_id', userId)
      .orderBy('id', 'desc')
      .limit(limit)
      .get()
    return rows.map(toRequest)
  }

  /**
   * A page of the tenant's requests, newest first, optionally with one status, before `cursor`.
   *
   * @example
   * await store.page({ status: 'failed', cursor: undefined, limit: 25 })
   */
  async page(filters: {
    readonly status: RequestStatus | undefined
    readonly cursor: string | undefined
    readonly limit: number
  }): Promise<RequestPage> {
    let query: RowQuery = this.#requestModel.query()
    if (filters.status !== undefined) query = query.where('status', filters.status)
    if (filters.cursor !== undefined) query = query.where('id', '<', Number(filters.cursor))
    const rows = await query
      .orderBy('id', 'desc')
      .limit(filters.limit + 1)
      .get()
    const data = rows.slice(0, filters.limit).map(toRequest)
    const last = data.at(-1)
    return { data, nextCursor: rows.length > filters.limit && last !== undefined ? last.id : null }
  }

  /**
   * Requests in `status` whose `column` time is at or before `before` (oldest first, at most
   * `limit`): due erasures, expired exports and codes, old finished requests.
   *
   * @example
   * await store.due('scheduled', 'scheduled_for', Date.now(), 100)
   */
  async due(
    statuses: readonly RequestStatus[],
    column: 'scheduled_for' | 'expires_at' | 'confirm_expires_at' | 'finished_at' | 'started_at',
    before: number,
    limit: number,
  ): Promise<StoredRequest[]> {
    const rows = await this.#requestModel
      .query()
      .whereIn('status', statuses)
      .where(column, '<=', before)
      .orderBy('id', 'asc')
      .limit(limit)
      .get()
    return rows.map(toRequest)
  }

  /**
   * Change a request atomically, only while it is in one of `from` (and, with `extra`, only while
   * that condition holds too). `true` when this call made the change.
   *
   * @example
   * await store.transition('5', ['pending'], { status: 'running', started_at: Date.now() })
   */
  async transition(
    id: string,
    from: readonly RequestStatus[],
    changes: RequestChanges,
    extra?: SqlFragment,
  ): Promise<boolean> {
    const model = this.#requestModel
    const tenant = tenantCondition(model, this.#tenant())
    const sets = Object.entries(changes).map(([column, value]) => sql`${sql.id(column)} = ${value}`)
    if (sets.length === 0) return false
    const statuses = sql.join(
      from.map((status) => sql`${status}`),
      ', ',
    )
    const result = await runStatement(
      model,
      'privacy: change a request',
      sql`UPDATE ${sql.id(REQUESTS_TABLE)} SET ${sql.join(sets, ', ')} WHERE ${tenant.where}${sql.id('id')} = ${Number(id)} AND ${sql.id('status')} IN (${statuses})${extra === undefined ? sql`` : sql` AND ${extra}`}`,
      tenant.options,
    )
    return result.rowsAffected === 1
  }

  /**
   * Run `work` in a transaction on the app's connection.
   *
   * @example
   * await store.transaction(() => source.erase.run(subject, ctx))
   */
  transaction<T>(work: () => Promise<T>): Promise<T> {
    return this.#requestModel.transaction(work)
  }

  /**
   * The app's connection, the one {@link transaction} runs on: statements run on it inside
   * `transaction(work)` join that transaction (the `privacy.erase` hook hands it to handlers).
   *
   * @example
   * await store.transaction(() => store.connection().run(statement))
   */
  connection(): Connection {
    return this.#requestModel.connection()
  }

  /**
   * Clear the subject's id from every request of theirs in this tenant (after their erasure):
   * only the pseudonym stays. `exceptId` (the running erasure) keeps its id until it completes,
   * so a cleanup that fails partway is retried with its subject still known.
   *
   * @example
   * await store.forgetUser('user', '7')
   */
  async forgetUser(userType: string, userId: string, exceptId?: string): Promise<void> {
    const model = this.#requestModel
    const tenant = tenantCondition(model, this.#tenant())
    await runStatement(
      model,
      'privacy: forget an erased user in requests',
      sql`UPDATE ${sql.id(REQUESTS_TABLE)} SET ${sql.id('user_id')} = ${null}, ${sql.id('requester_id')} = CASE WHEN ${sql.id('requester_type')} = ${userType} AND ${sql.id('requester_id')} = ${userId} THEN NULL ELSE ${sql.id('requester_id')} END WHERE ${tenant.where}${sql.id('user_type')} = ${userType} AND ${sql.id('user_id')} = ${userId}${exceptId === undefined ? sql`` : sql` AND ${sql.id('id')} <> ${Number(exceptId)}`}`,
      tenant.options,
    )
  }

  /**
   * Delete finished requests older than `before` (retention).
   *
   * @example
   * await store.pruneFinished(Date.now() - 365 * 86_400_000)
   */
  async pruneFinished(before: number): Promise<number> {
    const model = this.#requestModel
    const tenant = tenantCondition(model, this.#tenant())
    const finished = sql.join(
      (['downloaded', 'expired', 'completed', 'failed', 'cancelled'] as const).map(
        (s) => sql`${s}`,
      ),
      ', ',
    )
    const result = await runStatement(
      model,
      'privacy: retention of finished requests',
      sql`DELETE FROM ${sql.id(REQUESTS_TABLE)} WHERE ${tenant.where}${sql.id('status')} IN (${finished}) AND ${sql.id('finished_at')} < ${before}`,
      tenant.options,
    )
    return result.rowsAffected
  }

  /**
   * Append a consent record.
   *
   * @example
   * await store.recordConsent('user', '7', { purpose: 'newsletter', granted: true, version: '1', source: 'self', recordedAt: Date.now() })
   */
  async recordConsent(
    userType: string,
    userId: string,
    record: Omit<ConsentRecord, 'id'>,
  ): Promise<ConsentRecord> {
    const row = await this.#consentModel.forceCreate({
      user_type: userType,
      user_id: userId,
      purpose: record.purpose,
      granted: record.granted,
      version: record.version,
      source: record.source,
      recorded_at: record.recordedAt,
    })
    return toConsent(row)
  }

  /**
   * A user's consent history in this tenant, oldest first (at most `limit`).
   *
   * @example
   * await store.consents('user', '7', 10_000)
   */
  async consents(userType: string, userId: string, limit: number): Promise<ConsentRecord[]> {
    const rows = await this.#consentModel
      .query()
      .where('user_type', userType)
      .where('user_id', userId)
      .orderBy('id', 'asc')
      .limit(limit)
      .get()
    return rows.map(toConsent)
  }

  /**
   * The latest record per purpose of a user.
   *
   * @example
   * (await store.latestConsents('user', '7')).get('newsletter')?.granted
   */
  async latestConsents(userType: string, userId: string): Promise<Map<string, ConsentRecord>> {
    const latest = new Map<string, ConsentRecord>()
    // Newest first, so the first record seen per purpose is its current state.
    const rows = await this.#consentModel
      .query()
      .where('user_type', userType)
      .where('user_id', userId)
      .orderBy('id', 'desc')
      .limit(5_000)
      .get()
    for (const row of rows) {
      const record = toConsent(row)
      if (!latest.has(record.purpose)) latest.set(record.purpose, record)
    }
    return latest
  }

  /**
   * Replace a user's id in their consent records with their pseudonym (after their erasure): the
   * proof that consent was given or withdrawn survives without identifying them.
   *
   * @example
   * await store.pseudonymiseConsents('user', '7', 'p1_…')
   */
  async pseudonymiseConsents(userType: string, userId: string, ref: string): Promise<number> {
    const model = this.#consentModel
    const tenant = tenantCondition(model, this.#tenant())
    const result = await runStatement(
      model,
      'privacy: pseudonymise consent records',
      sql`UPDATE ${sql.id(CONSENTS_TABLE)} SET ${sql.id('user_id')} = ${ref} WHERE ${tenant.where}${sql.id('user_type')} = ${userType} AND ${sql.id('user_id')} = ${userId}`,
      tenant.options,
    )
    return result.rowsAffected
  }
}

function toRequest(row: ModelRow): StoredRequest {
  const kind = row['kind'] === 'erasure' ? 'erasure' : 'export'
  const status = REQUEST_STATUSES.find((candidate) => candidate === row['status']) ?? 'failed'
  const report = jsonValue(row['report'])
  return {
    id: String(row['id']),
    kind,
    status,
    userType: String(row['user_type']),
    userId: textValue(row['user_id']),
    subjectRef: String(row['subject_ref']),
    requestedBy: row['requested_by'] === 'admin' ? 'admin' : 'self',
    requesterType: textValue(row['requester_type']),
    requesterId: textValue(row['requester_id']),
    scope: row['scope'] === 'tenant' ? 'tenant' : 'full',
    confirmHash: textValue(row['confirm_hash']),
    confirmExpiresAt: numberValue(row['confirm_expires_at']),
    confirmAttempts: numberValue(row['confirm_attempts']) ?? 0,
    runAttempts: numberValue(row['run_attempts']) ?? 0,
    requestedAt: numberValue(row['requested_at']) ?? 0,
    confirmedAt: numberValue(row['confirmed_at']),
    scheduledFor: numberValue(row['scheduled_for']),
    startedAt: numberValue(row['started_at']),
    finishedAt: numberValue(row['finished_at']),
    expiresAt: numberValue(row['expires_at']),
    fileKey: textValue(row['file_key']),
    fileBytes: numberValue(row['file_bytes']),
    downloadedAt: numberValue(row['downloaded_at']),
    report: isReport(report) ? report : undefined,
  }
}

function toConsent(row: ModelRow): ConsentRecord {
  const granted = row['granted']
  return {
    id: String(row['id']),
    purpose: String(row['purpose']),
    granted:
      granted === true || granted === 1 || granted === '1' || granted === 't' || granted === 'true',
    version: String(row['version']),
    source: row['source'] === 'admin' ? 'admin' : 'self',
    recordedAt: numberValue(row['recorded_at']) ?? 0,
  }
}

function isReport(value: unknown): value is RequestReport {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { readonly sources?: unknown }).sources)
  )
}
