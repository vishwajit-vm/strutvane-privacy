/**
 * The privacy package's problem codes and its error class.
 *
 * Every problem the API answers with (RFC 9457, RFC-0003) carries a stable, lowercase
 * `snake_case` `code`; validation problems carry every issue at once. Messages come from the
 * catalog (`messages.ts`) and are built from our own validated values only: they never echo
 * personal data, a confirmation code, a file key, SQL or a stack trace.
 *
 * @module
 */
import type { ValidationIssue } from '@strutvane/framework/contracts'

/**
 * The stable problem codes.
 *
 * @example
 * const code: PrivacyProblemCode = 'privacy_not_found'
 */
export type PrivacyProblemCode =
  | 'privacy_invalid_config'
  | 'privacy_unauthenticated'
  | 'privacy_forbidden'
  | 'privacy_not_found'
  | 'privacy_validation_failed'
  | 'privacy_invalid_query'
  | 'privacy_unsupported_media_type'
  | 'privacy_payload_too_large'
  | 'privacy_rate_limited'
  | 'privacy_request_open'
  | 'privacy_invalid_state'
  | 'privacy_confirmation_failed'
  | 'privacy_reauth_required'
  | 'privacy_link_invalid'
  | 'privacy_export_gone'
  | 'privacy_tenant_required'
  | 'privacy_unavailable'

/**
 * The HTTP status of each code.
 *
 * @example
 * PROBLEM_STATUS.privacy_not_found // 404
 */
export const PROBLEM_STATUS: Readonly<Record<PrivacyProblemCode, number>> = Object.freeze({
  privacy_invalid_config: 500,
  privacy_unauthenticated: 401,
  privacy_forbidden: 403,
  privacy_not_found: 404,
  privacy_validation_failed: 422,
  privacy_invalid_query: 400,
  privacy_unsupported_media_type: 415,
  privacy_payload_too_large: 413,
  privacy_rate_limited: 429,
  privacy_request_open: 409,
  privacy_invalid_state: 409,
  privacy_confirmation_failed: 422,
  privacy_reauth_required: 403,
  privacy_link_invalid: 403,
  privacy_export_gone: 410,
  privacy_tenant_required: 403,
  privacy_unavailable: 503,
})

/**
 * The short title of each code (RFC 9457 `title`).
 *
 * @example
 * PROBLEM_TITLES.privacy_rate_limited // 'Too many requests'
 */
export const PROBLEM_TITLES: Readonly<Record<PrivacyProblemCode, string>> = Object.freeze({
  privacy_invalid_config: 'Privacy is misconfigured',
  privacy_unauthenticated: 'Unauthenticated',
  privacy_forbidden: 'Forbidden',
  privacy_not_found: 'Not found',
  privacy_validation_failed: 'Validation failed',
  privacy_invalid_query: 'Invalid query parameter',
  privacy_unsupported_media_type: 'Unsupported media type',
  privacy_payload_too_large: 'Payload too large',
  privacy_rate_limited: 'Too many requests',
  privacy_request_open: 'A request is already open',
  privacy_invalid_state: 'Not possible now',
  privacy_confirmation_failed: 'Confirmation failed',
  privacy_reauth_required: 'Confirm your identity',
  privacy_link_invalid: 'Invalid link',
  privacy_export_gone: 'Export gone',
  privacy_tenant_required: 'Team required',
  privacy_unavailable: 'Privacy requests unavailable',
})

/** Every code, for exhaustiveness tests and docs. */
export const PRIVACY_PROBLEM_CODES: readonly PrivacyProblemCode[] = Object.freeze(
  Object.keys(PROBLEM_STATUS) as PrivacyProblemCode[],
)

/**
 * A problem the privacy package raises on purpose: a code, catalog parameters, and for
 * validation problems every issue.
 *
 * @example
 * throw new PrivacyProblem('privacy_not_found')
 * throw new PrivacyProblem('privacy_request_open', { params: { id: '5' } })
 */
export class PrivacyProblem extends Error {
  override readonly name = 'PrivacyProblem'
  /** The stable, lowercase code. */
  readonly code: PrivacyProblemCode
  /** For `privacy_validation_failed`: every issue found. */
  readonly issues: readonly ValidationIssue[]
  /** Catalog parameters for the detail message (ids, names and limits only). */
  readonly params: Readonly<Record<string, string | number>>
  /** For `privacy_rate_limited`: seconds to wait, sent as `Retry-After`. */
  readonly retryAfter: number | undefined

  constructor(
    code: PrivacyProblemCode,
    options: {
      readonly issues?: readonly ValidationIssue[]
      readonly params?: Readonly<Record<string, string | number>>
      readonly retryAfter?: number
      /** The developer-facing message (logs, boot errors); never sent to clients. */
      readonly message?: string
      readonly cause?: unknown
    } = {},
  ) {
    super(
      options.message ?? code,
      options.cause === undefined ? undefined : { cause: options.cause },
    )
    this.code = code
    this.issues = options.issues ?? []
    this.params = options.params ?? {}
    this.retryAfter = options.retryAfter
  }

  /** The HTTP status for this problem. */
  get status(): number {
    return PROBLEM_STATUS[this.code]
  }
}

/**
 * Is `value` a {@link PrivacyProblem}?
 *
 * @example
 * if (isPrivacyProblem(error)) return problemResponse(error, catalog)
 */
export function isPrivacyProblem(value: unknown): value is PrivacyProblem {
  return value instanceof PrivacyProblem
}

/**
 * Did the ORM refuse a statement because no tenant is active? Checked by name and code: the
 * framework has two `TenantRequiredError` classes on 0.4.2, so `instanceof` can't be used
 * (RFC §11 gap 7).
 *
 * @example
 * if (isTenantRequired(error)) throw new PrivacyProblem('privacy_tenant_required')
 */
export function isTenantRequired(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { readonly code?: unknown }).code
  return error.name === 'TenantRequiredError' || code === 'tenant_required'
}

/**
 * A configuration error, raised at boot with the setting named.
 *
 * @example
 * throw configError('exports.disk must name a private disk')
 */
export function configError(detail: string): PrivacyProblem {
  return new PrivacyProblem('privacy_invalid_config', {
    params: { detail },
    message: `config/privacy.ts: ${detail}`,
  })
}

/**
 * A short, log-safe description of any thrown value: its name and code, never its message (a
 * database or source error message can quote personal data).
 *
 * @example
 * errorFields(new TypeError('x')) // { error: 'TypeError', code: null }
 */
export function errorFields(error: unknown): {
  readonly error: string
  readonly code: string | null
} {
  const code = (error as { readonly code?: unknown } | null)?.code
  return {
    error: error instanceof Error ? error.name.slice(0, 64) : typeof error,
    code: typeof code === 'string' ? code.slice(0, 64) : null,
  }
}
