/**
 * Export files on the private disk (RFC §4).
 *
 * - **Keys are ours only:** `privacy-exports/<request id>-<128 random bits>.json.enc`, inside the
 *   tenant's prefix when there is a tenant (`StorageManager.forTenant`). Nothing from a request
 *   (a name, a path, a header) ever reaches a key, and a key read back from the database is
 *   checked against that exact pattern, for that request, before any read or delete: a tampered
 *   row (`../../.env`) is refused, never followed.
 * - **Encrypted at rest** with the app's encrypter (AES-256-GCM, keys from `APP_KEY`), with the
 *   request id as the purpose: a file can't be swapped in for another request's.
 * - **Private:** written with `visibility: 'private'` on a disk the provider checked isn't public.
 * - **Bounded reads:** a file larger than an export can be is refused before it is decrypted.
 *
 * @module
 */
import { randomBytes } from 'node:crypto'
import type { Encrypter, StorageManager } from '@strutvane/framework'
import type { StorageDisk } from '@strutvane/framework/contracts'

/** The folder exports live in (inside the tenant's prefix). */
export const EXPORT_PREFIX = 'privacy-exports'

const REQUEST_ID = /^[1-9][0-9]{0,18}$/

/**
 * A stored export file is missing, too large, or not what we wrote.
 *
 * @example
 * throw new ExportFileError('export_file_invalid')
 */
export class ExportFileError extends Error {
  override readonly name = 'ExportFileError'
  readonly code: 'export_file_invalid' | 'export_file_missing' | 'export_file_too_large'
  constructor(code: ExportFileError['code']) {
    super(code)
    this.code = code
  }
}

/**
 * Options for {@link ExportFiles}.
 *
 * @example
 * new ExportFiles({ storage: () => app.make(StorageManagerToken), disk: 'local', encrypter: () => app.make(EncrypterToken), maxBytes: 26_214_400 })
 */
export interface ExportFilesOptions {
  readonly storage: () => StorageManager
  readonly disk: string
  readonly encrypter: () => Encrypter
  /** The largest export (plain text) in bytes; files are refused above what that encrypts to. */
  readonly maxBytes: number
}

/**
 * Reading and writing export files (see the module docs).
 *
 * @example
 * const { key } = await files.write(undefined, '5', json)
 */
export class ExportFiles {
  readonly #options: ExportFilesOptions

  constructor(options: ExportFilesOptions) {
    this.#options = options
  }

  /**
   * Is `key` a key this package made for `requestId`?
   *
   * @example
   * files.isKeyOf('privacy-exports/5-0123456789abcdef0123456789abcdef.json.enc', '5') // true
   */
  isKeyOf(key: string, requestId: string): boolean {
    if (!REQUEST_ID.test(requestId)) return false
    return new RegExp(`^${EXPORT_PREFIX}/${requestId}-[0-9a-f]{32}\\.json\\.enc$`).test(key)
  }

  /**
   * Encrypt and store an export; returns its key and plain-text size.
   *
   * @example
   * await files.write(currentTenant(), '5', text)
   */
  async write(
    tenant: string | undefined,
    requestId: string,
    text: string,
  ): Promise<{ readonly key: string; readonly bytes: number }> {
    if (!REQUEST_ID.test(requestId)) throw new ExportFileError('export_file_invalid')
    const key = `${EXPORT_PREFIX}/${requestId}-${randomBytes(16).toString('hex')}.json.enc`
    const sealed = this.#options.encrypter().encryptString(text, { purpose: purposeOf(requestId) })
    await this.#disk(tenant).put(key, sealed, {
      contentType: 'application/octet-stream',
      visibility: 'private',
    })
    return { key, bytes: Buffer.byteLength(text, 'utf8') }
  }

  /**
   * Read and decrypt an export.
   *
   * @throws ExportFileError for a key that isn't ours, a missing, oversized or tampered file.
   * @example
   * const text = await files.read(currentTenant(), '5', request.fileKey)
   */
  async read(tenant: string | undefined, requestId: string, key: string): Promise<string> {
    if (!this.isKeyOf(key, requestId)) throw new ExportFileError('export_file_invalid')
    // Base64url of the ciphertext plus the envelope: about 4/3 of the plain text, with headroom.
    const limit = Math.ceil(this.#options.maxBytes * 1.4) + 4_096
    let stream: ReadableStream<Uint8Array>
    try {
      stream = await this.#disk(tenant).get(key)
    } catch {
      throw new ExportFileError('export_file_missing')
    }
    const chunks: Uint8Array[] = []
    let size = 0
    const reader = stream.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > limit) {
          await reader.cancel().catch(() => undefined)
          throw new ExportFileError('export_file_too_large')
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    try {
      return this.#options
        .encrypter()
        .decryptString(Buffer.concat(chunks).toString('utf8'), { purpose: purposeOf(requestId) })
    } catch {
      throw new ExportFileError('export_file_invalid')
    }
  }

  /**
   * Delete an export (idempotent; a key that isn't ours for this request is left alone).
   *
   * @example
   * await files.delete(currentTenant(), '5', request.fileKey)
   */
  async delete(tenant: string | undefined, requestId: string, key: string): Promise<void> {
    if (!this.isKeyOf(key, requestId)) return
    await this.#disk(tenant).delete(key)
  }

  #disk(tenant: string | undefined): StorageDisk {
    const storage = this.#options.storage()
    return tenant === undefined
      ? storage.disk(this.#options.disk)
      : storage.forTenant(tenant, this.#options.disk)
  }
}

function purposeOf(requestId: string): string {
  return `privacy-export:${requestId}`
}
