/**
 * Every sentence the privacy API sends, in one catalog (RFC-0003: messages come from catalogs,
 * never hard-coded). An app translates by passing a partial catalog over this one (`messages` in
 * `config/privacy.ts`). Keys are stable; the last segment of a `privacy.issue.*` key is the issue
 * `code` clients react to.
 *
 * Placeholders are `{name}`; a missing parameter stays visible as `{name}` rather than becoming
 * "undefined". No message ever contains submitted text: parameters are member names, ids and
 * limits only.
 *
 * @module
 */

/** A message catalog: key → text with `{placeholders}`. */
export type MessageCatalog = Readonly<Record<string, string>>

/** The English catalog. */
export const PRIVACY_MESSAGES_EN: MessageCatalog = Object.freeze({
  'privacy.problem.privacy_invalid_config': 'The privacy package is misconfigured: {detail}.',
  'privacy.problem.privacy_unauthenticated': 'Sign in to manage your personal data.',
  'privacy.problem.privacy_forbidden': 'You may not do this.',
  'privacy.problem.privacy_not_found': 'There is nothing here, or you may not see it.',
  'privacy.problem.privacy_validation_failed': 'The request is not valid.',
  'privacy.problem.privacy_invalid_query': 'The query is not valid: {detail}.',
  'privacy.problem.privacy_unsupported_media_type':
    'Send the request as JSON (Content-Type: application/json).',
  'privacy.problem.privacy_payload_too_large': 'The request is larger than {max} bytes.',
  'privacy.problem.privacy_rate_limited': 'Too many privacy requests. Wait a while and try again.',
  'privacy.problem.privacy_request_open':
    'A request of this kind is already open (request {id}). Wait for it to finish, or cancel it.',
  'privacy.problem.privacy_invalid_state': 'This request can not be {action} now.',
  'privacy.problem.privacy_confirmation_failed':
    'The confirmation code is wrong or has expired. Ask for a new request if it expired.',
  'privacy.problem.privacy_reauth_required':
    'Confirm your password (sign in again) before asking for this.',
  'privacy.problem.privacy_link_invalid':
    'This download link is not valid any more. Open the request again for a new link.',
  'privacy.problem.privacy_export_gone':
    'This export was already downloaded or has expired. Ask for a new export.',
  'privacy.problem.privacy_tenant_required':
    'Privacy requests are kept per team: open a team first.',
  'privacy.problem.privacy_unavailable':
    'Privacy requests are not available right now. The error was logged.',
  'privacy.issue.invalid_json': 'The request body is not valid JSON.',
  'privacy.issue.not_an_object': 'The request body must be a JSON object.',
  'privacy.issue.unknown_member': '"{member}" is not allowed here.',
  'privacy.issue.required': '{attribute} is required.',
  'privacy.issue.invalid_type': '{attribute} must be a {expected}.',
  'privacy.issue.invalid_kind': '{attribute} must be one of: {allowed}.',
  'privacy.issue.invalid_user': '{attribute} must be a user id.',
  'privacy.issue.invalid_code': '{attribute} must be the code from the confirmation email.',
  'privacy.mail.confirm.subject_erasure': 'Confirm the erasure of personal data',
  'privacy.mail.confirm.subject_export': 'Confirm your personal data export',
  'privacy.mail.confirm.intro_erasure':
    'Someone (hopefully you) asked to erase personal data held about {who} in this app.',
  'privacy.mail.confirm.intro_export':
    'Someone (hopefully you) asked for a copy of the personal data held about {who} in this app.',
  'privacy.mail.confirm.who_self': 'your account',
  'privacy.mail.confirm.who_admin': 'user {id} (an administrator asked)',
  'privacy.mail.confirm.code': 'Your confirmation code: {code}',
  'privacy.mail.confirm.expiry_erasure':
    'It expires in {minutes} minutes. If you did not ask for this, ignore this email: nothing is erased without the code.',
  'privacy.mail.confirm.expiry_export':
    'It expires in {minutes} minutes. If you did not ask for this, ignore this email and change your password: nothing is exported without the code.',
})

/**
 * Fill a message's `{placeholders}` from `catalog`, falling back to English, then to the key.
 *
 * @example
 * formatMessage('privacy.problem.privacy_payload_too_large', { max: 4096 })
 * // 'The request is larger than 4096 bytes.'
 */
export function formatMessage(
  key: string,
  params: Readonly<Record<string, string | number>> = {},
  catalog: MessageCatalog = PRIVACY_MESSAGES_EN,
): string {
  const template =
    (Object.hasOwn(catalog, key) ? catalog[key] : undefined) ??
    (Object.hasOwn(PRIVACY_MESSAGES_EN, key) ? PRIVACY_MESSAGES_EN[key] : undefined) ??
    key
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : whole,
  )
}
