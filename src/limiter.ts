/**
 * Per-actor rate limits for privacy requests and consent changes (RFC §9), on the framework's
 * `RateLimitStoreToken` store: the same counters the `throttle` middleware uses, shared across
 * servers when the app binds a shared store (Redis), in memory otherwise.
 *
 * **Bypass-resistant by construction:** the key is the actor's type and id only (never the tenant
 * or the address), so switching teams or IPs doesn't reset it; and the counter is incremented
 * **before** it is compared, so a parallel burst can't all see a count under the limit.
 *
 * @module
 */
import type { CacheStore } from '@strutvane/framework'

/**
 * The limited kinds of request: `requests` (create, confirm, cancel, download; per hour) and
 * `consents` (per minute).
 *
 * @example
 * const kind: LimitKind = 'requests'
 */
export type LimitKind = 'requests' | 'consents'

/**
 * The outcome of one request.
 *
 * @example
 * const result: LimitResult = { ok: false, retryAfter: 42 }
 */
export type LimitResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly retryAfter: number }

/**
 * A rate limiter over per-window budgets.
 *
 * @example
 * const result = await limiter.hit('requests', { type: 'user', id: '7' })
 */
export interface PrivacyLimiter {
  hit(kind: LimitKind, actor: { readonly type: string; readonly id: string }): Promise<LimitResult>
}

/** The window of each kind, in seconds. */
export const WINDOWS: Readonly<Record<LimitKind, number>> = Object.freeze({
  requests: 3_600,
  consents: 60,
})

/**
 * A limiter allowing `budgets[kind]` requests per actor per window, counted in `store`.
 *
 * @example
 * const limiter = createLimiter(() => app.make(RateLimitStoreToken), { requests: 5, consents: 30 })
 */
export function createLimiter(
  store: () => CacheStore,
  budgets: Readonly<Record<LimitKind, number>>,
): PrivacyLimiter {
  return {
    async hit(kind, actor) {
      const bucket = `privacy:${kind}:${actor.type}:${actor.id}`
      const counters = store()
      const window = WINDOWS[kind]
      const count = await counters.increment(bucket, 1, window)
      if (count <= budgets[kind]) return { ok: true }
      const ttl = await counters.ttl(bucket)
      return { ok: false, retryAfter: Math.max(1, Math.ceil(ttl ?? window)) }
    },
  }
}
