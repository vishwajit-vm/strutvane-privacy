/**
 * The audit chain: what it records (no personal data), that it verifies, and that every kind of
 * tampering (an edited, deleted or reordered row, a rewritten hash without the key) is found, also
 * through `privacy:audit-verify` (exit code 3).
 */
import { KeyringToken } from '@strutvane/framework'
import { runWithoutTenant, sql, unsafeRaw } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { AuditChain } from '../src/audit.ts'
import { createPseudonyms } from '../src/refs.ts'
import { actor, type PrivacyApp, privacyApp, seed } from './helpers/app.ts'

const ADA = actor('1')

async function flow(fx: PrivacyApp): Promise<void> {
  await seed(fx)
  const created = await fx.json('POST', '/api/privacy/requests', {
    actor: ADA,
    body: { kind: 'export' },
  })
  const id = (created.body['data'] as { id: string }).id
  const shown = await fx.json('GET', `/api/privacy/requests/${id}`, { actor: ADA })
  await fx.call('GET', String((shown.body['data'] as { download_url: string }).download_url), {
    actor: ADA,
  })
  await fx.json('POST', '/api/privacy/requests', { actor: ADA, body: { kind: 'erasure' } })
  await fx.json('POST', '/api/privacy/requests/2/cancel', { actor: ADA })
}

async function tamper(fx: PrivacyApp, statement: ReturnType<typeof sql>): Promise<void> {
  await runWithoutTenant('test tamper', () =>
    fx.connection.run(unsafeRaw('test tamper', statement)),
  )
}

type VerifyCommand = { run(ctx: unknown): Promise<{ data: unknown; exitCode?: number }> }

function verifyCommand(fx: PrivacyApp): VerifyCommand {
  const command = fx.app.commands.find((c) => c.name === 'privacy:audit-verify')
  if (command === undefined) throw new Error('not registered')
  return command as unknown as VerifyCommand
}

const out = { success: () => undefined, warn: () => undefined }

describe('the audit chain', () => {
  it('records each step with pseudonyms only, and verifies', async () => {
    const fx = await privacyApp()
    await flow(fx)
    const rows = await fx.rows('privacy_audit')
    expect(rows.map((row) => row['event'])).toEqual([
      'request.created',
      'export.completed',
      'export.downloaded',
      'request.created',
      'request.cancelled',
    ])
    expect(rows.map((row) => Number(row['seq']))).toEqual([1, 2, 3, 4, 5])
    expect(Object.keys(rows[0] ?? {})).not.toContain('user_id')
    // The keyed columns are random-looking base64url / hex: they are checked by value, never
    // searched for short plain strings (a pseudonym can contain "Ada" by chance).
    const ref = fx.service().privacyRef('user', '1')
    for (const row of rows) {
      expect(row['subject_ref']).toBe(ref)
      // The subject acted on their own requests; background steps have no actor.
      expect([ref, null]).toContain(row['actor_ref'])
      expect(row['key_id']).toBe(fx.app.make(KeyringToken).current.id)
      expect(String(row['hash'])).toMatch(/^[0-9a-f]{64}$/)
      expect(String(row['prev_hash'])).toMatch(/^[0-9a-f]*$/)
    }
    expect(ref).toMatch(/^p1_[A-Za-z0-9_-]{43}$/)
    // Every other column is plain text written by the package: no personal data in any of it.
    const keyed = new Set(['subject_ref', 'actor_ref', 'key_id', 'hash', 'prev_hash'])
    const text = JSON.stringify(
      rows.map((row) => Object.entries(row).filter(([column]) => !keyed.has(column))),
    )
    for (const personal of ['Ada', 'ada@example.com', 'private note', 'user:1'])
      expect(text).not.toContain(personal)
    const verified = await fx.inApp(() => fx.service().verifyAudit())
    expect(verified).toEqual({ ok: true, rows: 5, head: { seq: 5, hash: rows[4]?.['hash'] } })
    const result = await verifyCommand(fx).run({ flags: {}, out })
    expect(result.exitCode).toBeUndefined()
  })

  it('finds an edited row', async () => {
    const fx = await privacyApp()
    await flow(fx)
    await tamper(
      fx,
      sql`UPDATE privacy_audit SET details = '{"kind":"export","scope":"tenant"}' WHERE seq = 1`,
    )
    expect(await fx.inApp(() => fx.service().verifyAudit())).toMatchObject({
      ok: false,
      brokenAt: 1,
      reason: 'hash',
    })
    expect((await verifyCommand(fx).run({ flags: {}, out })).exitCode).toBe(3)
  })

  it('finds a deleted row and a re-pointed link', async () => {
    const fx = await privacyApp()
    await flow(fx)
    await tamper(fx, sql`DELETE FROM privacy_audit WHERE seq = 3`)
    expect(await fx.inApp(() => fx.service().verifyAudit())).toMatchObject({
      ok: false,
      brokenAt: 3,
      reason: 'sequence',
    })
    const other = await privacyApp()
    await flow(other)
    await tamper(other, sql`UPDATE privacy_audit SET prev_hash = ${'0'.repeat(64)} WHERE seq = 2`)
    expect(await other.inApp(() => other.service().verifyAudit())).toMatchObject({
      brokenAt: 2,
      reason: 'link',
    })
  })

  it('finds a chain rewritten without the key, and an unknown key id', async () => {
    const fx = await privacyApp()
    await flow(fx)
    // An attacker with database access recomputes plain SHA-256 hashes: not the keyed HMAC.
    const { createHash } = await import('node:crypto')
    await tamper(
      fx,
      sql`UPDATE privacy_audit SET hash = ${createHash('sha256').update('x').digest('hex')} WHERE seq = 5`,
    )
    expect(await fx.inApp(() => fx.service().verifyAudit())).toMatchObject({
      brokenAt: 5,
      reason: 'hash',
    })
    const other = await privacyApp()
    await flow(other)
    await tamper(other, sql`UPDATE privacy_audit SET key_id = 'ffffffffffffffff' WHERE seq = 1`)
    expect(await other.inApp(() => other.service().verifyAudit())).toMatchObject({
      brokenAt: 1,
      reason: 'unknown_key',
    })
  })

  it('lets two writers append at once without forking the chain', async () => {
    const fx = await privacyApp()
    const { KeyringToken } = await import('@strutvane/framework')
    const refs = createPseudonyms(fx.app.make(KeyringToken))
    const chain = new AuditChain(refs, () => fx.clock.now())
    await fx.inApp(() =>
      Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          chain.append({
            event: 'request.created',
            requestId: String(i + 1),
            subjectRef: refs.of('user', String(i)),
            actorKind: 'system',
            actorRef: undefined,
            details: {},
          }),
        ),
      ),
    )
    expect((await fx.rows('privacy_audit')).map((row) => Number(row['seq']))).toEqual([
      1, 2, 3, 4, 5, 6,
    ])
    expect(await fx.inApp(() => chain.verify())).toMatchObject({ ok: true, rows: 6 })
    expect((await fx.inApp(() => chain.about([refs.of('user', '0')]))).length).toBe(1)
  })
})

describe('pseudonyms', () => {
  it('are keyed, stable, and survive a key rotation through candidates', async () => {
    const { Keyring } = await import('@strutvane/framework')
    const { randomBytes } = await import('node:crypto')
    const key = (): string => `base64:${randomBytes(32).toString('base64')}`
    const old = key()
    const first = createPseudonyms(Keyring.from(old))
    const rotated = createPseudonyms(Keyring.from(key(), old))
    expect(first.of('user', '1')).toBe(first.of('user', '1'))
    expect(first.of('user', '1')).not.toBe(first.of('user', '2'))
    expect(rotated.of('user', '1')).not.toBe(first.of('user', '1'))
    expect(rotated.candidates('user', '1')).toContain(first.of('user', '1'))
    expect(first.of('user', '1')).toMatch(/^p1_[A-Za-z0-9_-]{43}$/)
    expect(first.same('a', 'ab')).toBe(false)
  })
})
