/**
 * The privacy hooks (strutvane-privacy#30): another package exports and erases what it keeps about
 * a person through `privacy.collect` / `privacy.erase` on the framework's hook registry, without
 * importing this package. The stand-in below behaves like `@strutvane/auth`'s per-user tables:
 * text `user_id`, no foreign key to `users`, an IP address and a user agent, so nothing cascades
 * when the account row goes.
 *
 * Covered: the export carries the package's section; the erasure removes its rows and reports the
 * count; a handler that throws rolls its writes back and makes the erasure partial (retried, never
 * "completed"); a handler that drops the count fails closed; with no handler nothing breaks.
 */
import { HooksToken } from '@strutvane/framework/core'
import { sql, unsafeRaw } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import {
  PACKAGES_SOURCE,
  PRIVACY_COLLECT_HOOK,
  PRIVACY_ERASE_HOOK,
  type PrivacyCollectPayload,
  type PrivacyErasePayload,
} from '../src/index.ts'
import { actor, type PrivacyApp, privacyApp, seed } from './helpers/app.ts'

const ADA = actor('1')

/** A package's own per-user table, like auth_sessions: text user_id, no foreign key. */
async function sessionsTable(fx: PrivacyApp): Promise<void> {
  await fx.inApp(async () => {
    await fx.connection.run(
      unsafeRaw(
        'test: a package table',
        sql`CREATE TABLE pkg_sessions (user_id VARCHAR(36) NOT NULL, ip_address VARCHAR(45), user_agent TEXT)`,
      ),
    )
    for (const [user, ip] of [
      ['1', '203.0.113.7'],
      ['1', '198.51.100.9'],
      ['2', '192.0.2.1'],
    ])
      await fx.connection.run(
        unsafeRaw(
          'test: seed a package table',
          sql`INSERT INTO pkg_sessions (user_id, ip_address, user_agent) VALUES (${user}, ${ip}, ${'Firefox'})`,
        ),
      )
  })
}

async function sessionsOf(fx: PrivacyApp, user: string): Promise<Record<string, unknown>[]> {
  const result = await fx.inApp(() =>
    fx.connection.run(
      unsafeRaw(
        'test: read a package table',
        sql`SELECT ip_address FROM pkg_sessions WHERE user_id = ${user} ORDER BY ip_address`,
      ),
    ),
  )
  return [...result.rows]
}

/** What the package does on each hook, the way auth would handle them. */
function handle(fx: PrivacyApp, erase?: (payload: PrivacyErasePayload) => Promise<unknown>): void {
  const hooks = fx.app.make(HooksToken)
  hooks.on(
    PRIVACY_COLLECT_HOOK,
    async (raw) => {
      const payload = raw as PrivacyCollectPayload
      const result = await fx.connection.run(
        unsafeRaw(
          'test: collect',
          sql`SELECT ip_address, user_agent FROM pkg_sessions WHERE user_id = ${payload.subject.id} ORDER BY ip_address`,
        ),
      )
      return { ...payload, data: { ...payload.data, pkg: { sessions: [...result.rows] } } }
    },
    { name: 'pkg.privacyCollect' },
  )
  hooks.on(
    PRIVACY_ERASE_HOOK,
    async (raw) => {
      const payload = raw as PrivacyErasePayload
      if (erase !== undefined) return (await erase(payload)) as PrivacyErasePayload
      const result = await payload.db.run(
        unsafeRaw(
          'test: erase',
          sql`DELETE FROM pkg_sessions WHERE user_id = ${payload.subject.id}`,
        ),
      )
      return { ...payload, removed: payload.removed + result.rowsAffected }
    },
    { name: 'pkg.privacyErase' },
  )
}

async function eraseAda(fx: PrivacyApp): Promise<{ status: string; sources: unknown[] }> {
  const created = await fx.json('POST', '/api/privacy/requests', {
    actor: ADA,
    body: { kind: 'erasure' },
  })
  const id = (created.body['data'] as { id: string }).id
  const code = fx.codes().at(-1) ?? ''
  await fx.json('POST', `/api/privacy/requests/${id}/confirm`, { actor: ADA, body: { code } })
  const [request] = await fx.rows('privacy_requests')
  const report = JSON.parse(String(request?.['report'])) as { sources: unknown[] }
  return { status: String(request?.['status']), sources: report.sources }
}

const erasing = { settings: { erasure: { coolingOffHours: 0 } } }

describe('the privacy hooks (other packages, #30)', () => {
  it('puts what a package keeps about the user in their export, under its own key', async () => {
    const fx = await privacyApp()
    await seed(fx)
    await sessionsTable(fx)
    handle(fx)
    const created = await fx.json('POST', '/api/privacy/requests', {
      actor: ADA,
      body: { kind: 'export' },
    })
    const id = (created.body['data'] as { id: string }).id
    const shown = await fx.json('GET', `/api/privacy/requests/${id}`, { actor: ADA })
    const url = (shown.body['data'] as { download_url: string }).download_url
    const document = (await (await fx.call('GET', url, { actor: ADA })).json()) as {
      sources: Record<string, { data: unknown }>
    }
    expect(document.sources[PACKAGES_SOURCE]?.data).toEqual({
      pkg: {
        sessions: [
          { ip_address: '198.51.100.9', user_agent: 'Firefox' },
          { ip_address: '203.0.113.7', user_agent: 'Firefox' },
        ],
      },
    })
    // Only the subject's rows: Bo's session is not in Ada's export.
    expect(JSON.stringify(document)).not.toContain('192.0.2.1')
  })

  it("erases the package's rows with the account and reports how many went", async () => {
    const fx = await privacyApp(erasing)
    await seed(fx)
    await sessionsTable(fx)
    handle(fx)
    const { status, sources } = await eraseAda(fx)
    expect(status).toBe('completed')
    expect(sources).toContainEqual({
      name: PACKAGES_SOURCE,
      status: 'erased',
      strategy: 'delete',
      count: 2,
    })
    expect(await sessionsOf(fx, '1')).toEqual([])
    expect(await sessionsOf(fx, '2')).toEqual([{ ip_address: '192.0.2.1' }])
  })

  it('rolls a failing handler back and reports a partial erasure, never a completed one', async () => {
    const fx = await privacyApp(erasing)
    await seed(fx)
    await sessionsTable(fx)
    handle(fx, async (payload) => {
      await payload.db.run(
        unsafeRaw(
          'test: erase',
          sql`DELETE FROM pkg_sessions WHERE user_id = ${payload.subject.id}`,
        ),
      )
      throw Object.assign(new Error('store down'), { code: 'pkg_down' })
    })
    const { status, sources } = await eraseAda(fx)
    expect(status).toBe('scheduled') // retried later
    expect(sources).toContainEqual(
      expect.objectContaining({ name: PACKAGES_SOURCE, status: 'failed' }),
    )
    // The handler's delete ran inside the source's transaction, so it was rolled back.
    expect(await sessionsOf(fx, '1')).toHaveLength(2)
    // The other sources still ran.
    expect((await fx.rows('notes')).map((note) => note['user_id'])).toEqual(['2'])
  })

  it('fails closed when a handler loses the count (it may have lost the work too)', async () => {
    const fx = await privacyApp(erasing)
    await seed(fx)
    await sessionsTable(fx)
    handle(fx, async (payload) => ({ subject: payload.subject, db: payload.db }))
    const { status, sources } = await eraseAda(fx)
    expect(status).toBe('scheduled')
    expect(sources).toContainEqual({
      name: PACKAGES_SOURCE,
      status: 'failed',
      strategy: 'delete',
      error: 'privacy_hook_invalid',
    })
  })
})
