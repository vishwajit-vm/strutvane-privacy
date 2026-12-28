/**
 * Confirming an export or an erasure (RFC §4, §5): proof that the person asking is who the
 * session says.
 *
 * - **`code` mode (default):** a 10-character code (50 random bits, Crockford base 32, so it is
 *   easy to type and has no look-alike letters) is mailed to the acting user; only its SHA-256 is
 *   stored, it expires, and the number of wrong tries is capped. A hijacked session can't erase an
 *   account without the mailbox.
 * - **`reauth` mode:** the app binds {@link PrivacyReauthToken} with its own check (for example,
 *   when the user last confirmed their password); only a literal `true` confirms. This package
 *   ships no check: an add-on never imports another add-on, so it can't read auth's session.
 *
 * @module
 */
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto'
import {
  type HttpContext,
  Mailable,
  type MailContent,
  type MailEnvelope,
} from '@strutvane/framework'
import { type Token, token } from '@strutvane/framework/core'
import { formatMessage, type MessageCatalog } from './messages.ts'

/** Crockford base 32: no I, L, O, U. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** The length of a confirmation code. */
export const CODE_LENGTH = 10

/**
 * The app's re-authentication check, for `erasure.confirmation: 'reauth'`.
 *
 * @example
 * // myReauthCheck is the app's own function: this package ships none.
 * app.container.value(PrivacyReauthToken, { recentlyAuthenticated: (ctx) => myReauthCheck(ctx) })
 */
export interface PrivacyReauth {
  /** Did the user of this request re-authenticate recently? Only a literal `true` counts. */
  recentlyAuthenticated(ctx: HttpContext): Promise<boolean> | boolean
}

/**
 * Bound by the app (in a provider's `register()`) when erasures are confirmed by re-authentication.
 *
 * @example
 * app.container.value(PrivacyReauthToken, myReauthCheck)
 */
export const PrivacyReauthToken: Token<PrivacyReauth> = token<PrivacyReauth>(
  'strutvane.privacy.reauth',
)

/**
 * A new random confirmation code.
 *
 * @example
 * newCode() // 'K7Q2M9XC4D'
 */
export function newCode(): string {
  let code = ''
  for (let i = 0; i < CODE_LENGTH; i += 1) code += ALPHABET[randomInt(ALPHABET.length)]
  return code
}

/**
 * The stored form of a code: HMAC-SHA256 (hex) of its normalised form under `key` (derived from
 * `APP_KEY`, so someone who can read the table still can't try codes offline), bound to the
 * request id so a code for one request can't confirm another.
 *
 * @example
 * codeHash(key, '5', 'k7q2-m9xc4d') === codeHash(key, '5', 'K7Q2M9XC4D') // true
 */
export function codeHash(key: Buffer, requestId: string, code: string): string {
  return createHmac('sha256', key)
    .update(`privacy-confirm:${requestId}:${normaliseCode(code)}`)
    .digest('hex')
}

/**
 * Does `code` match the stored hash? Constant-time; a malformed code never matches.
 *
 * @example
 * codeMatches(key, '5', input, stored)
 */
export function codeMatches(key: Buffer, requestId: string, code: string, stored: string): boolean {
  if (!isCodeShaped(code)) return false
  const given = Buffer.from(codeHash(key, requestId, code), 'utf8')
  const expected = Buffer.from(stored, 'utf8')
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/**
 * Could `value` be a code (ignoring case, spaces and dashes)?
 *
 * @example
 * isCodeShaped('k7q2-m9xc4d') // true
 */
export function isCodeShaped(value: string): boolean {
  const code = normaliseCode(value)
  return code.length === CODE_LENGTH && [...code].every((char) => ALPHABET.includes(char))
}

function normaliseCode(value: string): string {
  return value
    .slice(0, 64)
    .replace(/[\s-]/g, '')
    .toUpperCase()
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0')
}

/**
 * The confirmation mail: the code and its expiry, nothing about the data.
 * `kind` picks the wording (`export` or `erasure`).
 *
 * @example
 * await mailer.to({ address: 'ada@example.com' }).send(new ErasureCodeMail('K7Q2M9XC4D', 30, 'your account', catalog))
 */
export class ErasureCodeMail extends Mailable {
  readonly #code: string
  readonly #minutes: number
  readonly #who: string
  readonly #kind: 'export' | 'erasure'
  readonly #catalog: MessageCatalog

  constructor(
    code: string,
    minutes: number,
    who: string,
    catalog: MessageCatalog,
    kind: 'export' | 'erasure' = 'erasure',
  ) {
    super()
    this.#code = code
    this.#minutes = minutes
    this.#who = who
    this.#kind = kind
    this.#catalog = catalog
  }

  /** The code (for tests that read it from a faked mailer). */
  get code(): string {
    return this.#code
  }

  override envelope(): MailEnvelope {
    return {
      subject: formatMessage(`privacy.mail.confirm.subject_${this.#kind}`, {}, this.#catalog),
    }
  }

  override content(): MailContent {
    const lines = [
      formatMessage(`privacy.mail.confirm.intro_${this.#kind}`, { who: this.#who }, this.#catalog),
      formatMessage('privacy.mail.confirm.code', { code: this.#code }, this.#catalog),
      formatMessage(
        `privacy.mail.confirm.expiry_${this.#kind}`,
        { minutes: this.#minutes },
        this.#catalog,
      ),
    ]
    return { text: lines.join('\n\n') }
  }
}
