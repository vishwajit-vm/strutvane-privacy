/**
 * Who may administer privacy requests: the app's policy decides, through the framework's
 * `PolicyRegistry`, and every doubt denies (ADR-0008's spirit: only a literal `true` allows; a
 * missing policy or method denies, and so does a policy that throws).
 *
 * The policy target is `PrivacyRequest` (`app/policies/privacy-request.policy.ts`, written by the
 * installer, denying everyone), with:
 *
 * - `viewAny(user)`: list and read the tenant's requests (reports, never data or links);
 * - `create(user, { kind, userId })`: file a request for a user (the app checks the user belongs
 *   to the admin's team);
 * - `cancel(user, { request })`: cancel a request before it runs.
 *
 * @module
 */
import type { AuthUser, PolicyRegistry } from '@strutvane/framework'

/**
 * What `create` is asked about.
 *
 * @example
 * const context: CreateContext = { kind: 'erasure', userId: '42' }
 */
export interface CreateContext {
  readonly kind: 'export' | 'erasure'
  readonly userId: string
}

/**
 * May `user` do `ability` with `record` under the policy of `target`? No policy, no method, an
 * answer other than `true`, or an error: no.
 *
 * @example
 * await may(registry, 'PrivacyRequest', 'viewAny', ctx.user, {})
 */
export async function may(
  registry: PolicyRegistry,
  target: string,
  ability: string,
  user: AuthUser | null,
  record: object,
): Promise<boolean> {
  try {
    return (await registry.allows({ name: target }, ability, user, record)) === true
  } catch {
    return false
  }
}
