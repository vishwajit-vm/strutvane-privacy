/**
 * Keyed pseudonyms and the audit chain's keys, derived from the app's keyring (`APP_KEY`).
 *
 * A pseudonym (`subject_ref`, `actor_ref`) is `p1_` + base64url(HMAC-SHA256(k, "type:id")), with
 * `k` derived for this purpose only. It is stable (the same user always gets the same one, so an
 * auditor can find a person's requests by computing it) and identifies no one without the key
 * (it is not a plain hash, which anyone could compute from a guessed id). After `key:rotate`,
 * {@link Pseudonyms.candidates} gives the pseudonyms under every key, so old records stay findable.
 *
 * @module
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Keyring } from '@strutvane/framework'

const SUBJECT_PURPOSE = 'privacy:subject-ref'
const AUDIT_PURPOSE = 'privacy:audit-chain'
const CODE_PURPOSE = 'privacy:confirm-code'

/**
 * Pseudonyms and audit hashes for one app.
 *
 * @example
 * const refs = createPseudonyms(app.make(KeyringToken))
 * refs.of('user', '42') // 'p1_…'
 */
export interface Pseudonyms {
  /** The pseudonym of `type:id` under the current key. */
  of(type: string, id: string): string
  /** The pseudonyms of `type:id` under every key, current first (for lookups after a rotation). */
  candidates(type: string, id: string): readonly string[]
  /** The key confirmation codes are hashed with (HMAC), derived for that purpose only. */
  readonly codeKey: Buffer
  /** The current key's public id (stored with each audit row). */
  readonly keyId: string
  /** HMAC-SHA256 of `text` (hex) under the audit key with this id, or `undefined` for an unknown key. */
  auditHash(keyId: string, text: string): string | undefined
  /** Constant-time comparison of two hex strings. */
  same(a: string, b: string): boolean
}

/**
 * Pseudonyms over `keyring` (see the module docs).
 *
 * @example
 * createPseudonyms(keyring).of('user', '7')
 */
export function createPseudonyms(keyring: Keyring): Pseudonyms {
  const subjectKeys = keyring.deriveAll(SUBJECT_PURPOSE)
  const current = keyring.current
  const mac = (key: Buffer, text: string): Buffer =>
    createHmac('sha256', key).update(text, 'utf8').digest()
  const pseudonym = (key: Buffer, type: string, id: string): string =>
    `p1_${mac(key, `${type}:${id}`).toString('base64url')}`
  return {
    keyId: current.id,
    codeKey: keyring.derive(CODE_PURPOSE, current),
    of: (type, id) => pseudonym(keyring.derive(SUBJECT_PURPOSE, current), type, id),
    candidates: (type, id) => subjectKeys.map((key) => pseudonym(key, type, id)),
    auditHash(keyId, text) {
      const key = keyring.byId(keyId)
      return key === undefined
        ? undefined
        : mac(keyring.derive(AUDIT_PURPOSE, key), text).toString('hex')
    },
    same(a, b) {
      const left = Buffer.from(a, 'utf8')
      const right = Buffer.from(b, 'utf8')
      return left.length === right.length && timingSafeEqual(left, right)
    },
  }
}
