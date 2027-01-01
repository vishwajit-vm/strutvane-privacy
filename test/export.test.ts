/**
 * Exports end to end: the request, the queued job (the real `sync` queue), the encrypted file on
 * the real local disk, the signed link and the document; and the failure paths: a source that
 * throws, times out or returns something that isn't plain data fails the export closed, and an
 * oversized export stores nothing.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { EncrypterToken, KeyringToken } from '@strutvane/framework'
import { describe, expect, it } from 'vitest'
import { EXPORT_FORMAT } from '../src/exporter.ts'
import { definePrivacySource } from '../src/source.ts'
import { actor, appSources, HOUR, type PrivacyApp, privacyApp, seed } from './helpers/app.ts'

const ADA = actor('1')

/** Every file under the app's storage, as paths relative to it. */
function storedFiles(fx: PrivacyApp): string[] {
  const root = join(fx.basePath, 'storage', 'app')
  const out: string[] = []
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path, `${prefix}${name}/`)
      else out.push(`${prefix}${name}`)
    }
  }
  walk(root, '')
  return out.filter(
    (path) => path.includes('privacy-exports') && !path.startsWith('.strutvane-disks'),
  )
}

async function exportFor(fx: PrivacyApp, who = ADA): Promise<Record<string, unknown>> {
  const created = await fx.json('POST', '/api/privacy/requests', {
    actor: who,
    body: { kind: 'export' },
  })
  expect(created.status).toBe(202)
  const id = (created.body['data'] as { id: string }).id
  const shown = await fx.json('GET', `/api/privacy/requests/${id}`, { actor: who })
  return shown.body['data'] as Record<string, unknown>
}

describe('exports', () => {
  it('builds an encrypted export of only the subject, downloadable once through a signed link', async () => {
    const fx = await privacyApp()
    await seed(fx)
    const request = await exportFor(fx)
    expect(request).toMatchObject({ kind: 'export', status: 'ready', requested_by: 'self' })
    const url = request['download_url']
    expect(typeof url).toBe('string')
    expect(String(url)).toMatch(/^\/api\/privacy\/requests\/1\/download\?expires=\d+&signature=/)
    // At rest: encrypted, never the plain data.
    const files = storedFiles(fx)
    expect(files).toHaveLength(1)
    const raw = readFileSync(join(fx.basePath, 'storage', 'app', files[0] ?? ''), 'utf8')
    // The file is exactly the framework encrypter's envelope `sv1.<key id>.<base64url(iv|tag|ct)>`.
    // The ciphertext is random, so it is never searched for short plain strings (a random
    // base64url body can contain "Ada" by chance); the envelope is checked instead.
    expect(raw).toMatch(/^sv1\.[^.]+\.[A-Za-z0-9_-]+$/)
    const [, keyId, body] = raw.split('.')
    // The only readable part besides the prefix is the key id: the app's current key, nothing else.
    expect(keyId).toBe(fx.app.make(KeyringToken).current.id)
    // The decoded body is iv + tag + ciphertext (12 + 16 + plain length, GCM adds no padding)…
    const sealed = Buffer.from(body ?? '', 'base64url')
    const encrypter = fx.app.make(EncrypterToken)
    const plain = encrypter.decryptString(raw, { purpose: 'privacy-export:1' })
    expect(sealed.length).toBe(12 + 16 + Buffer.byteLength(plain, 'utf8'))
    // …and does not hold the plain text: long, distinctive values only, so a chance match in
    // random bytes is impossible in practice (about 2^-120 per position).
    for (const value of ['ada@example.com', 'Ada private note'])
      expect(sealed.includes(Buffer.from(value, 'utf8'))).toBe(false)
    // Decrypting with the right key and purpose gives the subject's document back.
    expect(JSON.parse(plain)).toMatchObject({
      format: EXPORT_FORMAT,
      subject: { type: 'user', id: '1' },
      sources: { account: { data: [{ id: 1, name: 'Ada', email: 'ada@example.com' }] } },
    })
    // It is bound to this request: another request's purpose doesn't open it.
    expect(() => encrypter.decryptString(raw, { purpose: 'privacy-export:2' })).toThrow()

    const response = await fx.call('GET', String(url), { actor: ADA })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="personal-data-2026-12-13.json"',
    )
    expect(response.headers.get('cache-control')).toBe('no-store')
    const document = (await response.json()) as Record<string, unknown>
    expect(document['format']).toBe(EXPORT_FORMAT)
    expect(document['subject']).toEqual({ type: 'user', id: '1' })
    const sources = document['sources'] as Record<string, { data: unknown }>
    expect(sources['account']?.data).toEqual([{ id: 1, name: 'Ada', email: 'ada@example.com' }])
    expect(sources['notes']?.data).toEqual([
      { id: 1, text: 'Ada private note', written_ms: fx.clock.now() },
    ])
    expect(JSON.stringify(document)).not.toContain('Bo')
    expect(JSON.stringify(document)).not.toContain('hash-ada') // hidden column
    expect(Object.keys(sources)).toEqual([
      'notes',
      'privacy.consents',
      'privacy.requests',
      'privacy.packages',
      'account',
    ])
    expect(sources['privacy.requests']).toMatchObject({ retained: expect.any(String) })

    // Once: the file is gone and the link is used up.
    expect(storedFiles(fx)).toEqual([])
    const again = await fx.json('GET', String(url), { actor: ADA })
    expect(again.status).toBe(410)
    expect(again.body['code']).toBe('privacy_export_gone')
    const after = await fx.json('GET', '/api/privacy/requests/1', { actor: ADA })
    expect(after.body['data']).toMatchObject({ status: 'downloaded' })
    expect(after.body['data']).not.toHaveProperty('download_url')
  })

  it('refuses a second open export, and allows one after the first is cancelled', async () => {
    const fx = await privacyApp()
    await seed(fx)
    await exportFor(fx)
    const second = await fx.json('POST', '/api/privacy/requests', {
      actor: ADA,
      body: { kind: 'export' },
    })
    expect(second.status).toBe(409)
    expect(second.body).toMatchObject({ code: 'privacy_request_open' })
    expect(String(second.body['detail'])).toContain('request 1')
    const cancelled = await fx.json('POST', '/api/privacy/requests/1/cancel', { actor: ADA })
    expect(cancelled.body['data']).toMatchObject({ status: 'cancelled' })
    expect(storedFiles(fx)).toEqual([])
    const third = await fx.json('POST', '/api/privacy/requests', {
      actor: ADA,
      body: { kind: 'export' },
    })
    expect(third.status).toBe(202)
  })

  it('fails closed when a source throws, keeps nothing, and reports the source by name and code', async () => {
    const fx = await privacyApp({
      sources: [
        ...appSources(),
        definePrivacySource({
          name: 'crm',
          collect: () => {
            throw Object.assign(new Error('connection to crm.example failed for ada@example.com'), {
              code: 'crm_down',
            })
          },
          erase: { strategy: 'retain', reason: 'test' },
        }),
      ],
    })
    await seed(fx)
    const request = await exportFor(fx)
    // The first run failed and was put back for a retry; the job is due again in 5 minutes.
    expect(request).toMatchObject({ status: 'pending' })
    expect(request['report']).toMatchObject({ error: 'source_failed' })
    expect((request['report'] as { sources: unknown[] }).sources).toContainEqual({
      name: 'crm',
      status: 'failed',
      error: 'crm_down',
    })
    expect(storedFiles(fx)).toEqual([])
    // Retries run through privacy:process; the third run fails for good.
    for (let run = 0; run < 2; run += 1) {
      fx.clock.advance(HOUR)
      await fx.inApp(() => fx.service().processDue())
    }
    const failed = await fx.json('GET', '/api/privacy/requests/1', { actor: ADA })
    expect(failed.body['data']).toMatchObject({ status: 'failed' })
    expect(failed.body['data']).not.toHaveProperty('download_url')
    expect(storedFiles(fx)).toEqual([])
    // The log names the error, never its message (which quotes personal data).
    expect(JSON.stringify(fx.logger.entries)).not.toContain('ada@example.com')
  })

  it('fails a source that returns something other than plain data', async () => {
    const fx = await privacyApp({
      settings: { exports: { sourceTimeoutSeconds: 1 } },
      sources: [
        definePrivacySource({
          name: 'odd',
          collect: () => ({ when: new Map([['a', 1]]) }),
          erase: { strategy: 'retain', reason: 'test' },
        }),
      ],
    })
    await seed(fx)
    const request = await exportFor(fx)
    expect((request['report'] as { sources: unknown[] }).sources).toContainEqual({
      name: 'odd',
      status: 'failed',
      error: 'source_invalid_data',
    })
  })

  it('times out a source that never answers', async () => {
    const fx = await privacyApp({
      settings: { exports: { sourceTimeoutSeconds: 1 } },
      sources: [
        definePrivacySource({
          name: 'slow',
          collect: () => new Promise(() => undefined),
          erase: { strategy: 'retain', reason: 'test' },
        }),
      ],
    })
    await seed(fx)
    const request = await exportFor(fx)
    expect((request['report'] as { sources: unknown[] }).sources).toContainEqual({
      name: 'slow',
      status: 'failed',
      error: 'source_timeout',
    })
  })

  it('refuses an oversized export and stores nothing', async () => {
    const fx = await privacyApp({
      settings: { exports: { maxBytes: 2_048 } },
      sources: [
        definePrivacySource({
          name: 'big',
          collect: () => 'x'.repeat(4_000),
          erase: { strategy: 'retain', reason: 'test' },
        }),
      ],
    })
    await seed(fx)
    const request = await exportFor(fx)
    expect(request['report']).toMatchObject({ error: 'export_too_large' })
    expect(storedFiles(fx)).toEqual([])
  })

  it('refuses a table source with more rows than maxRows', async () => {
    const { tableSource } = await import('../src/table-source.ts')
    const fx = await privacyApp({
      sources: [
        tableSource({
          name: 'notes',
          table: 'notes',
          match: (user) => ({ user_id: user.id }),
          maxRows: 1,
          erase: { strategy: 'delete' },
        }),
      ],
    })
    await seed(fx)
    await fx.create('notes', { user_id: '1', text: 'second', written_ms: 0 })
    const request = await exportFor(fx)
    expect((request['report'] as { sources: unknown[] }).sources).toContainEqual({
      name: 'notes',
      status: 'failed',
      error: 'export_too_large',
    })
  })

  it('expires an unread export: the link stops working and the file is deleted', async () => {
    const fx = await privacyApp()
    await seed(fx)
    const request = await exportFor(fx)
    fx.clock.advance(73 * HOUR)
    const late = await fx.json('GET', String(request['download_url']), { actor: ADA })
    expect(late.status).toBe(403) // the link itself expired first (10 minutes)
    const counts = await fx.inApp(() => fx.service().prune(undefined))
    expect(counts.exportsExpired).toBe(1)
    expect(storedFiles(fx)).toEqual([])
    const shown = await fx.json('GET', '/api/privacy/requests/1', { actor: ADA })
    expect(shown.body['data']).toMatchObject({ status: 'expired' })
  })
})
