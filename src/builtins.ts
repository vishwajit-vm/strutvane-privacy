/**
 * The package's own sources: the personal data it holds itself (RFC §3, §7).
 *
 * - `privacy.consents`: the subject's consent history; on erasure their id is replaced by their
 *   pseudonym, so the proof that consent was given or withdrawn survives without identifying
 *   them (GDPR Art. 7(1)).
 * - `privacy.requests`: the subject's own privacy requests (statuses and times, never codes,
 *   files or links); kept on erasure as the record of the erasure itself, with the user id
 *   cleared once it completes (only the pseudonym stays).
 *
 * @module
 */
import { definePrivacySource, type PrivacySource } from './source.ts'
import type { PrivacyStore, StoredRequest } from './store.ts'

/** The name of the consents source. */
export const CONSENTS_SOURCE = 'privacy.consents'

/** The name of the requests source. */
export const REQUESTS_SOURCE = 'privacy.requests'

/**
 * The package's own sources over `store`.
 *
 * @example
 * registry.register(...builtinSources(store))
 */
export function builtinSources(store: PrivacyStore): readonly PrivacySource[] {
  return [
    definePrivacySource({
      name: CONSENTS_SOURCE,
      description: 'Your consent choices: what you agreed to or withdrew, and when.',
      order: 900,
      async collect(subject) {
        const records = await store.consents(subject.type, subject.id, 10_000)
        return records.map((record) => ({
          purpose: record.purpose,
          granted: record.granted,
          version: record.version,
          source: record.source,
          recorded_at: new Date(record.recordedAt).toISOString(),
        }))
      },
      erase: {
        strategy: 'pseudonymise',
        run: (subject) => store.pseudonymiseConsents(subject.type, subject.id, subject.ref),
      },
    }),
    definePrivacySource({
      name: REQUESTS_SOURCE,
      description: 'Your privacy requests (exports and erasures) and their status.',
      order: 950,
      async collect(subject) {
        const requests = await store.forUser(subject.type, subject.id, 1_000)
        return requests.map(requestSummary)
      },
      erase: {
        strategy: 'retain',
        reason:
          'The record of each privacy request is kept as proof that it was handled; your user id is removed from it when the erasure completes, only a pseudonym stays.',
      },
    }),
  ]
}

/**
 * A request as its subject sees it in an export: kind, status and times only.
 *
 * @example
 * requestSummary(request) // { id: '5', kind: 'export', status: 'ready', … }
 */
export function requestSummary(request: StoredRequest): Record<string, unknown> {
  return {
    id: request.id,
    kind: request.kind,
    status: request.status,
    requested_by: request.requestedBy,
    requested_at: new Date(request.requestedAt).toISOString(),
    finished_at: iso(request.finishedAt),
  }
}

function iso(value: number | undefined): string | null {
  return value === undefined ? null : new Date(value).toISOString()
}
