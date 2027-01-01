/**
 * `@strutvane/privacy`: GDPR tooling for a Strutvane app (RFC.md). **Not legal advice.**
 *
 * - **Sources** ({@link definePrivacySource}, {@link tableSource}, {@link PrivacyRegistryToken}):
 *   where the app and its packages declare the personal data they hold.
 * - **The service** ({@link PrivacyToken}): `hasConsent()`, `privacyRef()`, and the operations
 *   the API and commands use.
 * - **Hooks for other packages** ({@link PRIVACY_COLLECT_HOOK}, {@link PRIVACY_ERASE_HOOK}): how a
 *   package exports and erases what it holds about a person without importing this one.
 * - **Seams the app may bind:** {@link PrivacyReauthToken} (re-authentication for erasures),
 *   {@link PrivacyTenantsToken} (the tenants a user belongs to).
 *
 * The provider is `@strutvane/privacy/provider`; the installer `@strutvane/privacy/installer`.
 *
 * @example
 * import { PrivacyRegistryToken, tableSource } from '@strutvane/privacy'
 * app.make(PrivacyRegistryToken).register(tableSource({ name: 'notes', table: 'notes', match: (u) => ({ user_id: u.id }), erase: { strategy: 'delete' } }))
 *
 * @module
 */
export { AUDIT_EVENTS, type AuditEvent, type AuditVerification } from './audit.ts'
export { CONSENTS_SOURCE, REQUESTS_SOURCE } from './builtins.ts'
export { type PrivacyReauth, PrivacyReauthToken } from './confirm.ts'
export {
  isPrivacyProblem,
  PRIVACY_PROBLEM_CODES,
  PROBLEM_STATUS,
  PrivacyProblem,
  type PrivacyProblemCode,
} from './errors.ts'
export { EXPORT_FORMAT } from './exporter.ts'
export {
  PACKAGES_SOURCE,
  PRIVACY_COLLECT_HOOK,
  PRIVACY_ERASE_HOOK,
  type PrivacyCollectPayload,
  type PrivacyErasePayload,
  type PrivacyHookSubject,
} from './hooks.ts'
export { type PlainData, SourceDataError, toPlainData } from './json.ts'
export { formatMessage, type MessageCatalog, PRIVACY_MESSAGES_EN } from './messages.ts'
export {
  CONSENT_EVENT,
  type ConsentChangedPayload,
  ERASURE_SCHEDULED_TYPE,
  EXPORT_READY_TYPE,
  REQUEST_EVENT,
  type RequestChangedPayload,
} from './notify.ts'
export type { CreateContext } from './policy.ts'
export {
  type ActorRef,
  type ConsentView,
  PrivacyService,
  type RequestView,
} from './service.ts'
export { type PrivacySettings, resolveSettings } from './settings.ts'
export {
  definePrivacySource,
  type EraseRule,
  PrivacyRegistry,
  PrivacyRegistryToken,
  type PrivacySource,
  type PrivacySourceDefinition,
  type PrivacySubject,
  type RetentionContext,
  type RetentionRule,
  type SourceContext,
} from './source.ts'
export type { RequestKind, RequestStatus, SourceOutcome } from './store.ts'
export {
  type ColumnValue,
  ExportTooLargeError,
  type TableErase,
  type TableRetention,
  type TableSourceOptions,
  tableSource,
} from './table-source.ts'
export { type PrivacyTenants, PrivacyTenantsToken, PrivacyToken } from './tokens.ts'
