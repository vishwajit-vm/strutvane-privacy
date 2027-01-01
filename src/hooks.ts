/**
 * The privacy hooks: how another package exports and erases what it holds about a person without
 * importing this one (integration map §4, connection 3).
 *
 * **Why hooks?** Add-ons never import each other, and container tokens are identities a package
 * can only reach by importing the module that made them. So `@strutvane/auth` can't register a
 * source on `PrivacyRegistryToken`, and a `users` erasure (a direct `DELETE`, no model events)
 * never reached auth's own `resource.onWrite` clean-up: the person's sign-in sessions (IP address,
 * user agent), tokens, passkeys, recovery codes and team memberships stayed behind
 * (strutvane-privacy#30). Hooks are named by a string on the framework's `HooksToken` registry,
 * which every package already shares, so the package that owns the data handles it itself:
 *
 * - `privacy.collect` ({@link PrivacyCollectPayload}): add your section to `data` for an export.
 * - `privacy.erase` ({@link PrivacyErasePayload}): erase the subject's rows on `db` and add how
 *   many went to `removed`.
 *
 * Both run as one built-in source, `privacy.packages` (global, order 990: before the app's
 * `account` source at 1000). The erase hook runs inside that source's transaction on the app's
 * connection, so a handler that throws rolls its writes back, the source is reported as `failed`,
 * and the erasure is a partial one that runs again (fail closed). Handlers must be idempotent.
 *
 * @example
 * app.make(HooksToken).on('privacy.erase', async (payload) => {
 *   const p = payload as PrivacyErasePayload
 *   const removed = await deleteMyRows(p.db, p.subject.id)
 *   return { ...p, removed: p.removed + removed }
 * }, { name: 'my-package.privacyErase' })
 *
 * @module
 */
import type { Connection } from '@strutvane/framework/database'
import type { PrivacySource, PrivacySubject } from './source.ts'
import { definePrivacySource } from './source.ts'

/** The hook an export runs: handlers add their section to `data`. */
export const PRIVACY_COLLECT_HOOK = 'privacy.collect'

/** The hook an erasure runs: handlers erase the subject's rows and add to `removed`. */
export const PRIVACY_ERASE_HOOK = 'privacy.erase'

/** The name of the built-in source that runs both hooks. */
export const PACKAGES_SOURCE = 'privacy.packages'

/**
 * Who the data is about: the same `type` and `id` the app's sources match on (for example
 * `{ type: 'user', id: '42' }`). The pseudonym is left out on purpose: no handler needs it.
 */
export interface PrivacyHookSubject {
  readonly type: string
  readonly id: string
}

/**
 * The `privacy.collect` payload.
 *
 * @example
 * return { ...payload, data: { ...payload.data, auth: { sessions } } }
 */
export interface PrivacyCollectPayload {
  readonly subject: PrivacyHookSubject
  /** One key per package (its name, such as `auth`), holding plain JSON. */
  readonly data: Readonly<Record<string, unknown>>
}

/**
 * The `privacy.erase` payload.
 *
 * @example
 * return { ...payload, removed: payload.removed + (await deleteUserAuthRows(payload.db, payload.subject.id)) }
 */
export interface PrivacyErasePayload {
  readonly subject: PrivacyHookSubject
  /** The app's connection, inside the erasure's transaction: run your statements on it. */
  readonly db: Connection
  /** Rows removed so far by earlier handlers. */
  readonly removed: number
}

/** The part of the framework's hook registry this needs. */
export interface PrivacyHookRunner {
  run(hook: string, payload: unknown): Promise<unknown>
}

/**
 * The `privacy.packages` source over `hooks` (absent: it collects nothing and erases nothing).
 *
 * @example
 * registry.register(packagesSource(() => app.make(HooksToken), () => store.connection()))
 */
export function packagesSource(
  hooks: () => PrivacyHookRunner | undefined,
  db: () => Connection,
): PrivacySource {
  return definePrivacySource({
    name: PACKAGES_SOURCE,
    description:
      'What other installed packages keep about your account, such as sign-in sessions and team memberships.',
    scope: 'global',
    order: 990,
    async collect(subject) {
      const runner = hooks()
      if (runner === undefined) return {}
      const payload: PrivacyCollectPayload = { subject: hookSubject(subject), data: {} }
      const result = await runner.run(PRIVACY_COLLECT_HOOK, payload)
      const data = (result as { readonly data?: unknown } | null | undefined)?.data
      if (typeof data !== 'object' || data === null || Array.isArray(data))
        throw hookError(`${PRIVACY_COLLECT_HOOK}: a handler returned a payload without data`)
      return data
    },
    erase: {
      strategy: 'delete',
      async run(subject) {
        const runner = hooks()
        if (runner === undefined) return 0
        const payload: PrivacyErasePayload = { subject: hookSubject(subject), db: db(), removed: 0 }
        const result = await runner.run(PRIVACY_ERASE_HOOK, payload)
        const removed = (result as { readonly removed?: unknown } | null | undefined)?.removed
        // A handler that loses the count may also have lost its work: fail closed (partial).
        if (typeof removed !== 'number' || !Number.isSafeInteger(removed) || removed < 0)
          throw hookError(`${PRIVACY_ERASE_HOOK}: a handler returned a payload without a count`)
        return removed
      },
    },
  })
}

function hookSubject(subject: PrivacySubject): PrivacyHookSubject {
  return Object.freeze({ type: subject.type, id: subject.id })
}

function hookError(message: string): Error {
  return Object.assign(new Error(message), {
    name: 'PrivacyHookError',
    code: 'privacy_hook_invalid',
  })
}
