/**
 * The tamper-evident audit chain (`privacy_audit`, RFC §6).
 *
 * Every row holds **no personal data**: the subject and the actor as keyed pseudonyms, the
 * actor's kind, the request id, and details limited to source names, strategies, statuses,
 * counts and error codes. Rows form a chain per tenant: `seq` 1, 2, 3… (unique, so two writers
 * can't fork it: the loser retries with the next number), `prev_hash`, and
 * `hash = HMAC-SHA256(k, canonical row ‖ prev_hash)` with `k` derived from `APP_KEY` (its public
 * id is stored, so `key:rotate` keeps old rows verifiable). Editing, deleting or reordering a row
 * breaks the chain, and rewriting it needs the key, not just database access. Cutting rows off
 * the end leaves a shorter valid chain: `verify()` returns the head so it can be recorded
 * elsewhere and compared (`privacy:audit-verify` prints it).
 *
 * @module
 */
import { UniqueViolationError } from '@strutvane/framework/database'
import {
  jsonValue,
  type ModelRow,
  numberValue,
  type RowModel,
  requireTenantColumn,
  rowModel,
  textValue,
} from './orm.ts'
import type { Pseudonyms } from './refs.ts'

/** The audit table. */
export const AUDIT_TABLE = 'privacy_audit'

/** The events the chain records. */
export const AUDIT_EVENTS = [
  'request.created',
  'request.confirmed',
  'request.cancelled',
  'export.completed',
  'export.failed',
  'export.downloaded',
  'export.expired',
  'erasure.completed',
  'erasure.failed',
] as const

/**
 * One audit event name.
 *
 * @example
 * const event: AuditEvent = 'erasure.completed'
 */
export type AuditEvent = (typeof AUDIT_EVENTS)[number]

/**
 * Details an audit row may carry: names, statuses, counts and codes only.
 *
 * @example
 * const details: AuditDetails = { kind: 'erasure', sources: [{ name: 'comments', status: 'erased', count: 2 }] }
 */
export type AuditDetails = Readonly<Record<string, unknown>>

/**
 * A new audit entry.
 *
 * @example
 * const entry: AuditEntry = { event: 'request.created', requestId: '5', subjectRef: 'p1_…', actorKind: 'self', actorRef: 'p1_…', details: { kind: 'export' } }
 */
export interface AuditEntry {
  readonly event: AuditEvent
  readonly requestId: string | undefined
  readonly subjectRef: string
  readonly actorKind: 'self' | 'admin' | 'system'
  readonly actorRef: string | undefined
  readonly details: AuditDetails
}

/**
 * The result of {@link AuditChain.verify}.
 *
 * @example
 * const result: AuditVerification = { ok: false, rows: 12, brokenAt: 7, reason: 'hash' }
 */
export type AuditVerification =
  | {
      readonly ok: true
      readonly rows: number
      /**
       * The chain's last row (`null` when empty). Deleting rows from the end, or all of them,
       * leaves a shorter chain that still verifies: record the head somewhere else (a ticket, a
       * log shipped off the server) and compare, to notice that.
       */
      readonly head: { readonly seq: number; readonly hash: string } | null
    }
  | {
      readonly ok: false
      readonly rows: number
      readonly brokenAt: number
      readonly reason: 'sequence' | 'link' | 'hash' | 'unknown_key'
    }

const MAX_RETRIES = 8
const PAGE = 500

/**
 * The chain over the audit table.
 *
 * @example
 * const chain = new AuditChain(refs, () => clock.now())
 * await chain.append({ event: 'request.created', … })
 */
export class AuditChain {
  readonly #refs: Pseudonyms
  readonly #now: () => number
  #model: RowModel | undefined

  readonly #tenancy: boolean

  constructor(refs: Pseudonyms, now: () => number, tenancy = false) {
    this.#refs = refs
    this.#now = now
    this.#tenancy = tenancy
  }

  get #table(): RowModel {
    this.#model ??= requireTenantColumn(rowModel(AUDIT_TABLE), this.#tenancy)
    return this.#model
  }

  /**
   * Append an entry at the end of the current tenant's chain.
   *
   * @example
   * await chain.append(entry)
   */
  async append(entry: AuditEntry): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      const last = await this.#table.query().orderBy('seq', 'desc').first()
      const seq = (numberValue(last?.['seq']) ?? 0) + 1
      const prev = textValue(last?.['hash']) ?? ''
      const row = {
        seq,
        event: entry.event,
        request_id: entry.requestId ?? null,
        subject_ref: entry.subjectRef,
        actor_kind: entry.actorKind,
        actor_ref: entry.actorRef ?? null,
        details: JSON.stringify(entry.details),
        recorded_at: this.#now(),
        key_id: this.#refs.keyId,
        prev_hash: prev,
      }
      const hash = this.#refs.auditHash(row.key_id, canonical(row)) ?? ''
      try {
        await this.#table.forceCreate({ ...row, hash })
        return
      } catch (error) {
        // Another writer took this seq: read the new end of the chain and try again.
        if (!(error instanceof UniqueViolationError) || attempt >= MAX_RETRIES) throw error
      }
    }
  }

  /**
   * Walk the current tenant's chain and name the first row that doesn't fit.
   *
   * @example
   * const result = await chain.verify()
   * if (!result.ok) report(result.brokenAt)
   */
  async verify(): Promise<AuditVerification> {
    let expected = 1
    let prev = ''
    let rows = 0
    for (;;) {
      const page = await this.#table
        .query()
        .where('seq', '>=', expected)
        .orderBy('seq', 'asc')
        .limit(PAGE)
        .get()
      for (const row of page) {
        const seq = numberValue(row['seq']) ?? -1
        if (seq !== expected) return { ok: false, rows, brokenAt: expected, reason: 'sequence' }
        const stored = fieldsOf(row)
        if (stored.prev_hash !== prev) return { ok: false, rows, brokenAt: seq, reason: 'link' }
        const hash = this.#refs.auditHash(stored.key_id, canonical(stored))
        if (hash === undefined) return { ok: false, rows, brokenAt: seq, reason: 'unknown_key' }
        if (!this.#refs.same(hash, textValue(row['hash']) ?? ''))
          return { ok: false, rows, brokenAt: seq, reason: 'hash' }
        prev = textValue(row['hash']) ?? ''
        expected += 1
        rows += 1
      }
      if (page.length < PAGE)
        return { ok: true, rows, head: rows === 0 ? null : { seq: expected - 1, hash: prev } }
    }
  }

  /**
   * The entries about a subject (by any of their pseudonyms), oldest first: what an auditor looks
   * up, and what goes into the subject's own export.
   *
   * @example
   * await chain.about(refs.candidates('user', '7'))
   */
  async about(subjectRefs: readonly string[]): Promise<Record<string, unknown>[]> {
    const rows = await this.#table
      .query()
      .whereIn('subject_ref', subjectRefs)
      .orderBy('seq', 'asc')
      .limit(10_000)
      .get()
    return rows.map((row) => ({
      event: String(row['event']),
      request_id: textValue(row['request_id']) ?? null,
      actor: String(row['actor_kind']),
      details: jsonValue(row['details']) ?? null,
      recorded_at: new Date(numberValue(row['recorded_at']) ?? 0).toISOString(),
    }))
  }
}

interface ChainFields {
  readonly seq: number
  readonly event: string
  readonly request_id: string | null
  readonly subject_ref: string
  readonly actor_kind: string
  readonly actor_ref: string | null
  readonly details: string
  readonly recorded_at: number
  readonly key_id: string
  readonly prev_hash: string
}

function fieldsOf(row: ModelRow): ChainFields {
  const details = row['details']
  return {
    seq: numberValue(row['seq']) ?? 0,
    event: String(row['event']),
    request_id: textValue(row['request_id']) ?? null,
    subject_ref: String(row['subject_ref']),
    actor_kind: String(row['actor_kind']),
    actor_ref: textValue(row['actor_ref']) ?? null,
    // Stored as text; an engine that hands JSON back parsed gets it re-serialised the same way.
    details: typeof details === 'string' ? details : JSON.stringify(details),
    recorded_at: numberValue(row['recorded_at']) ?? 0,
    key_id: String(row['key_id']),
    prev_hash: textValue(row['prev_hash']) ?? '',
  }
}

/** The text a row's hash covers: every field, in a fixed order, as JSON. */
function canonical(row: ChainFields): string {
  return JSON.stringify([
    1,
    row.seq,
    row.event,
    row.request_id === null ? null : String(row.request_id),
    row.subject_ref,
    row.actor_kind,
    row.actor_ref,
    row.details,
    row.recorded_at,
    row.key_id,
    row.prev_hash,
  ])
}
