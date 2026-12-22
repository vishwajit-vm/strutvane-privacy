/**
 * Running every source's erasure (RFC §5).
 *
 * Sources run in erasure order, each in its own transaction (in each of the request's tenants for
 * `tenant` sources, outside any tenant for `global` ones). A source that throws is recorded as
 * `failed` (its error name and code, never its message) and **the others still run**: each is
 * independent, and the person asked for erasure. The caller reports any failure as a partial
 * erasure, never as done, and runs everything again later; sources must be idempotent (the
 * built-in strategies are).
 *
 * @module
 */
import { runWithoutTenant, runWithTenant } from '@strutvane/framework/database'
import { errorFields } from './errors.ts'
import type { PrivacySource, PrivacySubject, SourceContext } from './source.ts'
import type { SourceOutcome } from './store.ts'

/**
 * What {@link eraseAll} needs.
 *
 * @example
 * const input: EraseInput = { sources, subject, requestId: '6', tenants: [], includeGlobal: true, now: Date.now(), timeoutMs: 60_000, transaction: (work) => work() }
 */
export interface EraseInput {
  readonly sources: readonly PrivacySource[]
  readonly subject: PrivacySubject
  readonly requestId: string
  readonly tenants: readonly string[]
  readonly includeGlobal: boolean
  readonly now: number
  /** Each source's time; its signal is aborted then (the work isn't abandoned mid-transaction). */
  readonly timeoutMs: number
  /** Run `work` in a database transaction on the app's connection. */
  readonly transaction: <T>(work: () => Promise<T>) => Promise<T>
}

/**
 * Erase the subject's data from every source (see the module docs).
 *
 * @example
 * const outcomes = await eraseAll(input)
 * const partial = outcomes.some((outcome) => outcome.status === 'failed')
 */
export async function eraseAll(input: EraseInput): Promise<SourceOutcome[]> {
  const outcomes: SourceOutcome[] = []
  for (const source of input.sources) {
    const erase = source.erase
    if (erase.strategy === 'retain') {
      outcomes.push({
        name: source.name,
        status: 'retained',
        strategy: 'retain',
        reason: erase.reason.slice(0, 500),
      })
      continue
    }
    if (source.scope === 'global' && !input.includeGlobal) {
      outcomes.push({ name: source.name, status: 'skipped', strategy: erase.strategy })
      continue
    }
    const places: readonly (string | undefined)[] =
      source.scope === 'global' || input.tenants.length === 0 ? [undefined] : input.tenants
    let count = 0
    let counted = false
    try {
      for (const tenant of places) {
        const signal = AbortSignal.timeout(input.timeoutMs)
        const ctx: SourceContext = {
          requestId: input.requestId,
          kind: 'erasure',
          tenantId: tenant,
          signal,
          now: input.now,
          maxBytes: Number.MAX_SAFE_INTEGER,
        }
        // biome-ignore lint/suspicious/noConfusingVoidType: what an eraser returns (EraseRule.run).
        const work = (): Promise<number | undefined | void> =>
          input.transaction(() => erase.run(input.subject, ctx))
        const changed =
          source.scope === 'global'
            ? await runWithoutTenant(`privacy: erase ${source.name}`, work)
            : tenant === undefined
              ? await work()
              : await runWithTenant(tenant, work)
        if (typeof changed === 'number' && Number.isFinite(changed)) {
          count += changed
          counted = true
        }
      }
      outcomes.push({
        name: source.name,
        status: 'erased',
        strategy: erase.strategy,
        ...(counted ? { count } : {}),
      })
    } catch (error) {
      const fields = errorFields(error)
      outcomes.push({
        name: source.name,
        status: 'failed',
        strategy: erase.strategy,
        error: fields.code ?? fields.error,
      })
    }
  }
  return outcomes
}
