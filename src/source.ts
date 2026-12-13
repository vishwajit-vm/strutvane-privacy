/**
 * The source registry: where the app and its packages declare the personal data they hold (RFC
 * §3). Nothing is discovered by guessing tables: a table is exported or erased only because a
 * source for it was registered.
 *
 * - {@link definePrivacySource} checks a source when it is defined, and refuses one that doesn't
 *   say what erasure does (fail closed: an eraser can't be found missing on the day someone asks).
 * - {@link PrivacyRegistry} holds them, refuses duplicate names, and hands them out in erasure
 *   order.
 * - {@link PrivacyRegistryToken} is how an app or a package reaches the registry (integration
 *   map §2, container tokens): `app.make(PrivacyRegistryToken).register(source)` in a provider's
 *   `boot()`.
 *
 * @module
 */
import { type Token, token } from '@strutvane/framework/core'
import { NAME } from './settings.ts'

/**
 * The person a request is about.
 *
 * @example
 * const subject: PrivacySubject = { type: 'user', id: '42', ref: 'p1_3f…' }
 */
export interface PrivacySubject {
  /** The actor type (`user`). */
  readonly type: string
  /** The user's id. */
  readonly id: string
  /**
   * A keyed pseudonym of the user (HMAC of `type:id` under a key derived from `APP_KEY`): stable,
   * and identifying no one without the key. What `pseudonymise` writes in place of an id.
   */
  readonly ref: string
}

/**
 * What a source is told while it works.
 *
 * @example
 * const ctx: SourceContext = { requestId: '5', kind: 'export', tenantId: undefined, signal: AbortSignal.timeout(1000), now: Date.now(), maxBytes: 1_048_576 }
 */
export interface SourceContext {
  /** The privacy request this work belongs to. */
  readonly requestId: string
  readonly kind: 'export' | 'erasure'
  /** The tenant the source runs in (`undefined` for global sources and apps without tenancy). */
  readonly tenantId: string | undefined
  /** Aborted when the source's time is up: pass it to `fetch` and long loops. */
  readonly signal: AbortSignal
  /** The current time (epoch ms, from the app's clock). */
  readonly now: number
  /**
   * For exports: the bytes the export may still grow by. A source that builds large answers
   * should stop (throw) once it would pass this, instead of building it all first.
   */
  readonly maxBytes: number
}

/**
 * What a retention rule is told when `privacy:prune` runs it.
 *
 * @example
 * const ctx: RetentionContext = { tenantId: undefined, now: Date.now() }
 */
export interface RetentionContext {
  readonly tenantId: string | undefined
  readonly now: number
}

/** The strategies that change data. */
export const ERASE_STRATEGIES = ['delete', 'anonymise', 'pseudonymise'] as const

/**
 * How a source erases (RFC §5).
 *
 * - `delete`: the data is removed.
 * - `anonymise`: the personal values are replaced by fixed ones (the row stays, unlinkable).
 * - `pseudonymise`: identifiers are replaced by `subject.ref` (rows stay linkable to each other,
 *   not to the person, without the key).
 * - `retain`: kept, for the stated `reason` (a legal obligation, a dispute); the reason is in the
 *   export and the erasure report.
 *
 * @example
 * const erase: EraseRule = { strategy: 'delete', run: async (subject) => deleteNotes(subject.id) }
 */
export type EraseRule =
  | {
      readonly strategy: (typeof ERASE_STRATEGIES)[number]
      /** Erase the subject's data; return how many records changed, if known. Must be idempotent. */
      // biome-ignore lint/suspicious/noConfusingVoidType: an eraser may return nothing (`async run() { await forget() }`).
      run(subject: PrivacySubject, ctx: SourceContext): Promise<number | undefined | void>
    }
  | { readonly strategy: 'retain'; readonly reason: string }

/**
 * A retention rule: data older than `days` is removed by `privacy:prune` (for every user).
 *
 * @example
 * const retention: RetentionRule = { days: 365, prune: async (cutoff) => deleteOlderThan(cutoff) }
 */
export interface RetentionRule {
  /** Days kept by default (`retention.sources.<name>` in config overrides it). */
  readonly days: number
  /** Remove what is older than `cutoff` (epoch ms); return how many records went. */
  prune(cutoff: number, ctx: RetentionContext): Promise<number>
}

/**
 * One place personal data lives (RFC §3).
 *
 * @example
 * definePrivacySource({ name: 'crm-notes', collect: (user) => crm.notesAbout(user.id), erase: { strategy: 'delete', run: (user) => crm.forget(user.id) } })
 */
export interface PrivacySourceDefinition {
  /** Unique, `/^[a-z][a-z0-9_.-]{0,63}$/`: the key in the export and the report. */
  readonly name: string
  /** What this data is, for people (the export, `privacy:sources`). */
  readonly description?: string
  /**
   * `tenant` (default): runs in the request's tenant. `global`: runs outside any tenant, and only
   * for the subject's own requests or requests without a tenant (RFC §3, tenancy).
   */
  readonly scope?: 'tenant' | 'global'
  /** Erasure order, ascending (default 100): the account itself last (for example 1000). */
  readonly order?: number
  /** The subject's data: plain JSON (dates and bigints are converted). */
  collect(subject: PrivacySubject, ctx: SourceContext): unknown
  /** What erasure does. Required: a source that can't be erased must say so (`retain`). */
  readonly erase: EraseRule
  /** An optional retention rule. */
  readonly retention?: RetentionRule
}

/**
 * A checked source, as the registry holds it.
 *
 * @example
 * const source: PrivacySource = definePrivacySource({ name: 'x', collect: () => [], erase: { strategy: 'retain', reason: 'tax law' } })
 */
export interface PrivacySource extends PrivacySourceDefinition {
  readonly description: string
  readonly scope: 'tenant' | 'global'
  readonly order: number
}

/**
 * Check a source definition and fill in its defaults.
 *
 * @throws TypeError naming the problem: a bad name, no `collect`, no `erase` (or an unknown
 *   strategy, or `retain` without a reason), a bad scope, order or retention.
 * @example
 * export const notes = definePrivacySource({ name: 'notes', collect: (u) => Note.where('user_id', u.id).get(), erase: { strategy: 'delete', run: (u) => deleteNotes(u.id) } })
 */
export function definePrivacySource(definition: PrivacySourceDefinition): PrivacySource {
  const { name } = definition
  if (typeof name !== 'string' || !NAME.test(name))
    throw new TypeError(
      'A privacy source needs a name: lowercase letters, digits, _ . - (at most 64), such as "comments".',
    )
  const where = `Privacy source "${name}"`
  if (typeof definition.collect !== 'function')
    throw new TypeError(`${where} needs collect(subject, ctx), returning the subject's data.`)
  const erase: unknown = definition.erase
  if (typeof erase !== 'object' || erase === null)
    throw new TypeError(
      `${where} must say what erasure does: erase: { strategy: 'delete' | 'anonymise' | 'pseudonymise', run } or { strategy: 'retain', reason }.`,
    )
  const strategy = (erase as { readonly strategy?: unknown }).strategy
  if (strategy === 'retain') {
    const reason = (erase as { readonly reason?: unknown }).reason
    if (typeof reason !== 'string' || reason.trim().length === 0 || reason.length > 500)
      throw new TypeError(
        `${where} keeps its data (retain): give the reason (at most 500 characters).`,
      )
  } else if (
    !ERASE_STRATEGIES.some((known) => known === strategy) ||
    typeof (erase as { readonly run?: unknown }).run !== 'function'
  )
    throw new TypeError(
      `${where}: erase.strategy must be delete, anonymise, pseudonymise (with run) or retain (with a reason).`,
    )
  const scope = definition.scope ?? 'tenant'
  if (scope !== 'tenant' && scope !== 'global')
    throw new TypeError(`${where}: scope must be 'tenant' or 'global'.`)
  const order = definition.order ?? 100
  if (!Number.isInteger(order) || order < -100_000 || order > 100_000)
    throw new TypeError(`${where}: order must be a whole number.`)
  const description = definition.description ?? ''
  if (typeof description !== 'string' || description.length > 500)
    throw new TypeError(`${where}: description must be a text of at most 500 characters.`)
  const retention = definition.retention
  if (
    retention !== undefined &&
    (!Number.isInteger(retention.days) ||
      retention.days < 1 ||
      retention.days > 36_500 ||
      typeof retention.prune !== 'function')
  )
    throw new TypeError(`${where}: retention needs days (1 to 36500) and prune(cutoff, ctx).`)
  return Object.freeze({ ...definition, description, scope, order })
}

/**
 * The registered sources.
 *
 * @example
 * const registry = new PrivacyRegistry()
 * registry.register(definePrivacySource({ name: 'notes', collect: () => [], erase: { strategy: 'retain', reason: 'kept for 10 years by tax law' } }))
 */
export class PrivacyRegistry {
  readonly #sources = new Map<string, PrivacySource>()

  /**
   * Add sources. A definition that isn't checked yet is checked here.
   *
   * @throws TypeError on a duplicate name (two packages claiming one name is a conflict to fix,
   *   never something to resolve silently) or an invalid definition.
   * @example
   * app.make(PrivacyRegistryToken).register(notes, invoices)
   */
  register(...sources: readonly PrivacySourceDefinition[]): this {
    for (const definition of sources) {
      const source = definePrivacySource(definition)
      if (this.#sources.has(source.name))
        throw new TypeError(
          `A privacy source named "${source.name}" is already registered. Source names must be unique: rename one.`,
        )
      this.#sources.set(source.name, source)
    }
    return this
  }

  /** Is a source with this name registered? */
  has(name: string): boolean {
    return this.#sources.has(name)
  }

  /**
   * Every source, in erasure order (ascending `order`, then name): the order exports list them
   * in too.
   *
   * @example
   * registry.list().map((source) => source.name)
   */
  list(): readonly PrivacySource[] {
    return [...this.#sources.values()].sort(
      (a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    )
  }
}

/**
 * The app's source registry (bound by the provider in `register()`).
 *
 * @example
 * app.make(PrivacyRegistryToken).register(tableSource({ name: 'notes', table: 'notes', match: (u) => ({ user_id: u.id }), erase: { strategy: 'delete' } }))
 */
export const PrivacyRegistryToken: Token<PrivacyRegistry> = token<PrivacyRegistry>(
  'strutvane.privacy.registry',
)
