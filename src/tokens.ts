/**
 * The container tokens the package provides or reads, in their own module so app code and the
 * provider can both use them without importing each other.
 *
 * @module
 */
import { type Token, token } from '@strutvane/framework/core'
import type { PrivacyService } from './service.ts'

/**
 * The running app's privacy service (bound at boot when the package is enabled): consent checks
 * for app code, pseudonyms for auditors, and the operations the API and the commands use.
 *
 * @example
 * if (await app.make(PrivacyToken).hasConsent(user, 'newsletter')) await sendNewsletter(user)
 */
export const PrivacyToken: Token<PrivacyService> = token<PrivacyService>(
  'strutvane.privacy.service',
)

/**
 * The tenants a user belongs to, when the app binds it (RFC §3 tenancy): a user's own export or
 * erasure then runs the `tenant` sources in each of them, so "delete my account" reaches every
 * team, not only the one the request was made in.
 *
 * @example
 * app.container.value(PrivacyTenantsToken, { tenantsOf: async (user) => memberships(user.id) })
 */
export interface PrivacyTenants {
  /** The ids of the tenants `subject` belongs to (UUIDs). */
  tenantsOf(subject: { readonly type: string; readonly id: string }): Promise<readonly string[]>
}

/**
 * Bound by the app when its users belong to several tenants.
 *
 * @example
 * app.container.value(PrivacyTenantsToken, resolver)
 */
export const PrivacyTenantsToken: Token<PrivacyTenants> = token<PrivacyTenants>(
  'strutvane.privacy.tenants',
)
