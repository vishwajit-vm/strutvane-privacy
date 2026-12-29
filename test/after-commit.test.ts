/**
 * Jobs are queued after the caller's transaction commits (acceptance A-19, 2026-12-29).
 *
 * In a teams app on PostgreSQL the request runs inside a tenant transaction, and the default
 * `sync` queue ran the export job at once, in its own tenant transaction on another pooled
 * connection. That transaction could not see the uncommitted `pending` row, so the job's claim
 * found nothing and the export stayed `pending` forever, with no job in the `jobs` table. Here the
 * request is confirmed inside a transaction: the job must not run until it commits, and must run
 * then. With the `database` queue the job row must appear only after the commit.
 */
import { createQueueTables } from '@strutvane/framework/queue'
import { describe, expect, it } from 'vitest'
import { actor, type PrivacyApp, privacyApp, seed } from './helpers/app.ts'

const TENANT = '11111111-1111-4111-8111-111111111111'

async function requestExport(fx: PrivacyApp, tenant: string | undefined): Promise<string> {
  const created = await fx.json('POST', '/api/privacy/requests', {
    actor: actor('1', ['member'], tenant),
    body: { kind: 'export' },
  })
  expect(created.body['data']).toMatchObject({ status: 'awaiting_confirmation' })
  return String((created.body['data'] as { id: unknown }).id)
}

async function status(fx: PrivacyApp, id: string, tenant: string | undefined): Promise<unknown> {
  const rows = await fx.rows('privacy_requests', tenant)
  return rows.find((row) => String(row['id']) === id)?.['status']
}

describe('jobs after commit (A-19)', () => {
  for (const tenancy of [false, true])
    it(`runs a sync export only once the confirming transaction commits (tenancy ${tenancy})`, async () => {
      const tenant = tenancy ? TENANT : undefined
      const fx = await privacyApp({ tenancy, settings: { exports: { confirmation: 'code' } } })
      await seed(fx, tenant)
      const id = await requestExport(fx, tenant)
      const code = fx.codes().at(-1)
      let inside: unknown
      await fx.inApp(
        () =>
          fx.connection.transaction(async () => {
            const confirmed = await fx.json('POST', `/api/privacy/requests/${id}/confirm`, {
              actor: actor('1', ['member'], tenant),
              body: { code },
            })
            expect(confirmed.status).toBe(200)
            inside = await status(fx, id, tenant)
          }),
        tenant,
      )
      expect(inside).toBe('pending')
      expect(await status(fx, id, tenant)).toBe('ready')
      expect(fx.logger.messages('warn')).not.toContain('privacy: a job could not be queued')
    })

  it('writes the database queue job only after the commit', async () => {
    const fx = await privacyApp({
      config: { queue: { default: 'database' } },
      settings: { exports: { confirmation: 'code' } },
    })
    await createQueueTables(fx.connection)
    await seed(fx)
    const id = await requestExport(fx, undefined)
    const code = fx.codes().at(-1)
    let inside = -1
    await fx.inApp(() =>
      fx.connection.transaction(async () => {
        await fx.json('POST', `/api/privacy/requests/${id}/confirm`, {
          actor: actor('1'),
          body: { code },
        })
        inside = (await fx.rows('jobs')).length
      }),
    )
    expect(inside).toBe(0)
    expect(await fx.rows('jobs')).toHaveLength(1)
    expect(await status(fx, id, undefined)).toBe('pending')
  })
})
