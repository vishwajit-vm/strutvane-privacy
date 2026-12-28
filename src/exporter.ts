/**
 * Building an export document from the sources (RFC §4).
 *
 * - **Only the subject:** every source is asked about one subject, the request's.
 * - **Where each source runs:** `tenant` sources in each of the request's tenants
 *   (`runWithTenant`), `global` sources outside any tenant, and only when the request may reach
 *   them (`includeGlobal`, RFC §3 tenancy).
 * - **Fail closed:** a source that throws, times out or returns something that isn't plain data
 *   fails the whole export ({@link ExportFailure}, naming the source and an error code): an
 *   incomplete copy must not be handed over as "your data".
 * - **Bounded:** the document is measured while it is built and fails past `maxBytes`, before
 *   anything is stored.
 *
 * @module
 */
import { runWithoutTenant, runWithTenant } from '@strutvane/framework/database'
import { errorFields } from './errors.ts'
import { byteLength, toPlainData } from './json.ts'
import type { PrivacySource, PrivacySubject, SourceContext } from './source.ts'
import type { SourceOutcome } from './store.ts'
import { ExportTooLargeError } from './table-source.ts'

/** The export document's format tag. */
export const EXPORT_FORMAT = 'strutvane.privacy.export/1'

/**
 * The export failed; `outcomes` says which sources were read and which one failed.
 *
 * @example
 * throw new ExportFailure('export_too_large', outcomes)
 */
export class ExportFailure extends Error {
  override readonly name = 'ExportFailure'
  readonly code: string
  readonly outcomes: readonly SourceOutcome[]
  constructor(code: string, outcomes: readonly SourceOutcome[]) {
    super(code)
    this.code = code
    this.outcomes = outcomes
  }
}

/**
 * A source took longer than its time.
 *
 * @example
 * throw new SourceTimeoutError()
 */
export class SourceTimeoutError extends Error {
  override readonly name = 'SourceTimeoutError'
  readonly code = 'source_timeout'
}

/**
 * What {@link buildExport} needs.
 *
 * @example
 * const input: ExportInput = { sources, subject, requestId: '5', tenants: [], includeGlobal: true, now: Date.now(), timeoutMs: 60_000, maxBytes: 26_214_400, signal }
 */
export interface ExportInput {
  readonly sources: readonly PrivacySource[]
  readonly subject: PrivacySubject
  readonly requestId: string
  /** The tenants `tenant` sources run in (empty: the app has no tenancy; run them as they are). */
  readonly tenants: readonly string[]
  /** Run `global` sources (the subject asked, or the request has no tenant). */
  readonly includeGlobal: boolean
  readonly now: number
  readonly timeoutMs: number
  readonly maxBytes: number
  /** The job's own signal (aborted on the job's timeout). */
  readonly signal?: AbortSignal
}

/**
 * Build the export document (see the module docs).
 *
 * @throws ExportFailure on any source failure or when the document grows past `maxBytes`.
 * @example
 * const { text, outcomes } = await buildExport(input)
 */
export async function buildExport(
  input: ExportInput,
): Promise<{ readonly text: string; readonly outcomes: readonly SourceOutcome[] }> {
  const outcomes: SourceOutcome[] = []
  const head = `{"format":${JSON.stringify(EXPORT_FORMAT)},"generated_at":${JSON.stringify(new Date(input.now).toISOString())},"subject":${JSON.stringify({ type: input.subject.type, id: input.subject.id })},"tenants":${JSON.stringify(input.tenants)},"sources":{`
  const parts: string[] = [head]
  let size = byteLength(head) + 2
  let first = true
  const add = (name: string, section: unknown): void => {
    const text = `${first ? '' : ','}${JSON.stringify(name)}:${JSON.stringify(section)}`
    size += byteLength(text)
    if (size > input.maxBytes) throw new ExportFailure('export_too_large', outcomes)
    parts.push(text)
    first = false
  }
  for (const source of input.sources) {
    if (source.scope === 'global' && !input.includeGlobal) {
      // Said in the document too: a copy that silently lacks a section reads as complete.
      add(source.name, {
        description: source.description,
        scope: source.scope,
        skipped: 'not_in_scope',
      })
      outcomes.push({ name: source.name, status: 'skipped' })
      continue
    }
    const base = { description: source.description, scope: source.scope }
    let data: unknown
    try {
      if (source.scope === 'global' || input.tenants.length === 0)
        data = await collectOne(source, input, undefined, input.maxBytes - size)
      else if (input.tenants.length === 1)
        data = await collectOne(source, input, input.tenants[0], input.maxBytes - size)
      else {
        const byTenant = Object.create(null) as Record<string, unknown>
        let used = 0
        for (const tenant of input.tenants) {
          const part = await collectOne(source, input, tenant, input.maxBytes - size - used)
          used += byteLength(JSON.stringify(part))
          if (size + used > input.maxBytes) throw new ExportTooLargeError(source.name)
          byTenant[tenant] = part
        }
        data = { by_tenant: byTenant }
      }
    } catch (error) {
      const fields = errorFields(error)
      outcomes.push({ name: source.name, status: 'failed', error: fields.code ?? fields.error })
      throw new ExportFailure('source_failed', outcomes)
    }
    add(source.name, {
      ...base,
      data,
      ...(source.erase.strategy === 'retain' ? { retained: source.erase.reason } : {}),
    })
    outcomes.push({ name: source.name, status: 'exported' })
  }
  parts.push('}}')
  return { text: parts.join(''), outcomes }
}

async function collectOne(
  source: PrivacySource,
  input: ExportInput,
  tenant: string | undefined,
  maxBytes: number,
): Promise<unknown> {
  const controller = new AbortController()
  const signal =
    input.signal === undefined
      ? controller.signal
      : AbortSignal.any([controller.signal, input.signal])
  const ctx: SourceContext = {
    requestId: input.requestId,
    kind: 'export',
    tenantId: tenant,
    signal,
    now: input.now,
    maxBytes: Math.max(0, maxBytes),
  }
  const work = async (): Promise<unknown> => toPlainData(await source.collect(input.subject, ctx))
  const scoped = (): Promise<unknown> =>
    source.scope === 'global'
      ? runWithoutTenant(`privacy: export ${source.name}`, work)
      : tenant === undefined
        ? work()
        : runWithTenant(tenant, work)
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new SourceTimeoutError('source_timeout'))
    }, input.timeoutMs)
  })
  try {
    return await Promise.race([scoped(), timeout])
  } finally {
    clearTimeout(timer)
  }
}
