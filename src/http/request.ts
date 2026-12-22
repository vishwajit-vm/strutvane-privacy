/**
 * Reading a write request's JSON body safely, and its members strictly.
 *
 * - **Size:** `Content-Length` above the cap is refused before reading, and the stream is cut off
 *   as soon as it passes the cap (a client may lie about, or omit, the length): `413`.
 * - **Type:** only `application/json` (or `application/*+json`) by its media-type essence, so a
 *   cross-site form (`text/plain`) never gets parsed: `415`.
 * - **Shape:** a JSON object with only the members the route documents. Anything else is a `422`
 *   naming the member (`__proto__` and `constructor` included: `JSON.parse` makes them own
 *   properties, and they are refused like any unknown member, never merged anywhere).
 *
 * @module
 */

import type { ValidationIssue } from '@strutvane/framework/contracts'
import { PrivacyProblem } from '../errors.ts'
import { formatMessage, type MessageCatalog } from '../messages.ts'

/** The longest member name echoed back in an issue. */
export const MAX_MEMBER_ECHO = 64

/**
 * Read the body of `request` as a JSON object of at most `maxBytes` bytes.
 *
 * @throws PrivacyProblem `privacy_unsupported_media_type`, `privacy_payload_too_large` or
 *   `privacy_validation_failed` (`invalid_json`, `not_an_object`).
 * @example
 * const input = await readJsonObject(ctx.request, 32_768, catalog)
 */
export async function readJsonObject(
  request: Request,
  maxBytes: number,
  catalog: MessageCatalog,
): Promise<Readonly<Record<string, unknown>>> {
  const essence = (request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase()
  if (essence !== 'application/json' && !/^application\/[a-z0-9.+-]+\+json$/.test(essence ?? ''))
    throw new PrivacyProblem('privacy_unsupported_media_type')
  const tooLarge = (): PrivacyProblem =>
    new PrivacyProblem('privacy_payload_too_large', { params: { max: maxBytes } })
  const declared = request.headers.get('content-length')
  if (declared !== null && (!/^\d{1,15}$/.test(declared) || Number(declared) > maxBytes))
    throw tooLarge()
  let text = ''
  if (request.body !== null) {
    const reader = request.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > maxBytes) {
          await reader.cancel().catch(() => undefined)
          throw tooLarge()
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
    } catch {
      throw invalid([issue([], 'invalid_json', {}, catalog)])
    }
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw invalid([issue([], 'invalid_json', {}, catalog)])
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw invalid([issue([], 'not_an_object', {}, catalog)])
  return value as Readonly<Record<string, unknown>>
}

/**
 * Issues for every member of `input` that isn't in `allowed`.
 *
 * @example
 * unknownMembers({ body: 'x', admin: true }, ['body'], catalog) // [{ code: 'unknown_member', … }]
 */
export function unknownMembers(
  input: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  catalog: MessageCatalog,
): ValidationIssue[] {
  return Object.keys(input)
    .filter((member) => !allowed.includes(member))
    .slice(0, 20)
    .map((member) =>
      issue([member], 'unknown_member', { member: member.slice(0, MAX_MEMBER_ECHO) }, catalog),
    )
}

/**
 * One validation issue with its message from the catalog. Path segments are clipped, so a
 * client's member name is never reflected at any length.
 *
 * @example
 * issue(['body'], 'too_long', { attribute: 'body', max: 5000 }, catalog)
 */
export function issue(
  path: readonly (string | number)[],
  code: string,
  params: Readonly<Record<string, string | number>>,
  catalog: MessageCatalog,
): ValidationIssue {
  const clipped = path.map((segment) =>
    typeof segment === 'string' ? segment.slice(0, MAX_MEMBER_ECHO) : segment,
  )
  const attribute = typeof clipped[0] === 'string' ? clipped[0] : 'The request'
  return {
    path: clipped,
    field: clipped.join('.'),
    code,
    ...(Object.keys(params).length === 0 ? {} : { params: { ...params } }),
    message: formatMessage(`privacy.issue.${code}`, { attribute, ...params }, catalog),
  }
}

/**
 * A `422 privacy_validation_failed` carrying `issues`.
 *
 * @example
 * throw invalid([issue(['body'], 'required', {}, catalog)])
 */
export function invalid(issues: readonly ValidationIssue[]): PrivacyProblem {
  return new PrivacyProblem('privacy_validation_failed', { issues })
}
