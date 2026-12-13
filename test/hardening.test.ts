/**
 * Hardening, class by class: tenant sources over tables without a tenant column, exports that
 * would outlive an erasure, byte budgets while collecting, confirmation of exports, privacy tables
 * that aren't per tenant, erasures that have started, takeovers, the admin routes' order of
 * checks, parallel wrong codes, non-user admins, skipped sections, served disks, duplicate
 * requests and notifications to the subject.
 */
import { NotificationManagerToken } from '@strutvane/framework'
import { runWithoutTenant, sql, unsafeRaw } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { PrivacyReauthToken } from '../src/confirm.ts'
import { definePrivacySource } from '../src/source.ts'
import { tableSource } from '../src/table-source.ts'
import {
  actor,
  appSources,
  HOUR,
  type PrivacyApp,
  privacyApp,
  seed,
  TENANT_A,
} from './helpers/app.ts'

const ADA = actor('1')
const ADMIN = actor('3', ['privacy-admin'])

async function confirmWithCode(fx: PrivacyApp, id: string, who = ADA, admin = false) {
  const code = fx.codes().at(-1) ?? ''
  const base = admin ? '/api/privacy/admin/requests' : '/api/privacy/requests'
  return fx.json('POST', `${base}/${id}/confirm`, { actor: who, body: { code } })
}

describe('tenant sources over tables without a tenant column', () => {
  it('are refused when they run in a tenant: a team admin never erases a global table', async () => {
    const profiles = tableSource({
      name: 'profiles',
      table: 'users', // no tenant column: every team's users
      match: (user) => ({ id: user.id }),
      erase: { strategy: 'delete' },
    })
    const fx = await privacyApp({
      tenancy: true,
      settings: { erasure: { coolingOffHours: 0 } },
      sources: [...appSources().filter((source) => source.name !== 'account'), profiles],
    })
    await seed(fx, TENANT_A)
    await fx.create('users', { name: 'Admin', email: 'admin@example.com' })
    const adminA = actor('3', ['privacy-admin'], TENANT_A)
    await fx.json('POST', '/api/privacy/admin/requests', {
      actor: adminA,
      body: { kind: 'erasure', user_id: '1' },
    })
    const done = await confirmWithCode(fx, '1', adminA, true)
    expect(done.body['data']).toMatchObject({ status: 'scheduled' }) // partial: retried, never completed
    expect((await fx.rows('users')).map((user) => user['name'])).toEqual(['Ada', 'Bo', 'Admin'])
    const report = (
      done.body['data'] as { report: { sources: { name: string; status: string }[] } }
    ).report
    expect(report.sources.find((source) => source.name === 'profiles')?.status).toBe('failed')
    // An export fails closed the same way.
    const inA = actor('2', ['member'], TENANT_A)
    await fx.json('POST', '/api/privacy/requests', { actor: inA, body: { kind: 'export' } })
    const exported = await fx.json('GET', '/api/privacy/requests/2', { actor: inA })
    expect(exported.body['data']).toMatchObject({
      status: 'pending',
      report: { error: 'source_failed' },
    })
  })
})

describe('exports and erasure', () => {
  it('an erasure cancels the open exports and deletes their files', async () => {
    const fx = await privacyApp({ settings: { erasure: { coolingOffHours: 0 } } })
    await seed(fx)
    await fx.json('POST', '/api/privacy/requests', { actor: ADA, body: { kind: 'export' } })
    expect((await fx.rows('privacy_requests'))[0]).toMatchObject({ status: 'ready' })
    await fx.json('POST', '/api/privacy/requests', { actor: ADA, body: { kind: 'erasure' } })
    await confirmWithCode(fx, '2')
    const rows = await fx.rows('privacy_requests')
    expect(
      rows.map((row) => [row['kind'], row['status'], row['file_key'], row['user_id']]),
    ).toEqual([
      ['export', 'cancelled', null, null],
      ['erasure', 'completed', null, null],
    ])
    const audit = (await fx.rows('privacy_audit')).map((row) => [row['event'], row['details']])
    expect(audit).toContainEqual(['request.cancelled', '{"reason":"erased"}'])
  })

  it('an export finishing after the erasure is never made ready', async () => {
    const fx = await privacyApp({
      settings: { erasure: { coolingOffHours: 0 } },
      sources: [
        ...appSources(),
        definePrivacySource({
          name: 'slow',
          // While this export collects, the erasure runs to completion.
          collect: async () => {
            await fx.inApp(() => fx.service().runErasure('2'))
            return []
          },
          erase: { strategy: 'retain', reason: 'test' },
        }),
      ],
      config: { queue: { default: 'database' } }, // jobs can't be queued: run them by hand
    })
    await seed(fx)
    await fx.json('POST', '/api/privacy/requests', { actor: ADA, body: { kind: 'export' } })
    await fx.json('POST', '/api/privacy/requests', { actor: ADA, body: { kind: 'erasure' } })
    await confirmWithCode(fx, '2')
    expect(await fx.inApp(() => fx.service().runExport('1'))).toBe('skipped')
    const rows = await fx.rows('privacy_requests')
    expect(rows.map((row) => row['status'])).toEqual(['cancelled', 'completed'])
    const { readdirSync } = await import('node:fs')
    const { join } = await import('node:path')
    const listing = readdirSync(join(fx.basePath, 'storage', 'app'), { recursive: true }).map(
      String,
    )
    expect(listing.filter((path) => path.endsWith('.json.enc'))).toEqual([])
  })
})

describe('budgets and confirmation of exports', () => {
  it('a table source stops at the byte budget instead of reading everything', async () => {
    const fx = await privacyApp({ settings: { exports: { maxBytes: 4_096 } } })
    for (let i = 0; i < 40; i += 1)
      await fx.create('notes', { user_id: '1', text: 'x'.repeat(200), written_ms: i })
    await fx.json('POST', '/api/privacy/requests', { actor: ADA, body: { kind: 'export' } })
    const shown = await fx.json('GET', '/api/privacy/requests/1', { actor: ADA })
    expect(
      (shown.body['data'] as { report: { sources: unknown[] } }).report.sources,
    ).toContainEqual({
      name: 'notes',
      status: 'failed',
      error: 'export_too_large',
    })
  })

  it('exports are confirmed by a mailed code by default', async () => {
    const fx = await privacyApp({ settings: { exports: { confirmation: 'code' } } })
    await seed(fx)
    const created = await fx.json('POST', '/api/privacy/requests', {
      actor: ADA,
      body: { kind: 'export' },
    })
    expect(created.body['data']).toMatchObject({ status: 'awaiting_confirmation' })
    const envelope = await fx.mail?.sent[0]?.mailable?.envelope()
    expect(envelope?.subject).toBe('Confirm your personal data export')
    // Nothing is built before the code.
    fx.clock.advance(HOUR)
    await fx.inApp(() => fx.service().processDue())
    expect((await fx.rows('privacy_requests'))[0]).toMatchObject({
      status: 'awaiting_confirmation',
    })
    fx.clock.advance(-HOUR)
    const wrong = await fx.json('POST', '/api/privacy/requests/1/confirm', {
      actor: ADA,
      body: { code: '0000000000' },
    })
    expect(wrong.status).toBe(422)
    const ok = await confirmWithCode(fx, '1')
    expect(ok.body['data']).toMatchObject({ status: 'ready' })
  })

  it('exports can be confirmed by re-authentication', async () => {
    let fresh = false
    const fx = await privacyApp({
      settings: { exports: { confirmation: 'reauth' } },
      before: (app) =>
        app.container.value(PrivacyReauthToken, { recentlyAuthenticated: () => fresh }),
    })
    await seed(fx)
    const refused = await fx.json('POST', '/api/privacy/requests', {
      actor: ADA,
      body: { kind: 'export' },
    })
    expect(refused.status).toBe(403)
    fresh = true
    const ok = await fx.json('POST', '/api/privacy/requests', {
      actor: ADA,
      body: { kind: 'export' },
    })
    expect(ok.body['data']).toMatchObject({ status: 'ready' })
    await expect(privacyApp({ settings: { exports: { confirmation: 'reauth' } } })).rejects.toThrow(
      /PrivacyReauthToken/,
    )
  })
})

describe('mixed confirmation modes', () => {
  it('erasure by re-auth and exports by code: each kind is confirmed its own way', async () => {
    const fx = await privacyApp({
      settings: { exports: { confirmation: 'code' }, erasure: { confirmation: 'reauth' } },
      before: (app) =>
        app.container.value(PrivacyReauthToken, { recentlyAuthenticated: () => true }),
    })
    await seed(fx)
    await fx.json('POST', '/api/privacy/requests', { actor: ADA, body: { kind: 'export' } })
    const missing = await fx.json('POST', '/api/privacy/requests/1/confirm', { actor: ADA })
    expect(missing.status).toBe(422)
    expect(missing.body['issues']).toMatchObject([{ path: ['code'], code: 'required' }])
    // A missing code used up no attempt.
    expect((await fx.rows('privacy_requests'))[0]).toMatchObject({ confirm_attempts: 0 })
    expect((await confirmWithCode(fx, '1')).body['data']).toMatchObject({ status: 'ready' })
    const erasure = await fx.json('POST', '/api/privacy/requests', {
      actor: ADA,
      body: { kind: 'erasure' },
    })
    expect(erasure.body['data']).toMatchObject({ status: 'scheduled' })
  })

  it('exports by re-auth and erasure by code', async () => {
    const fx = await privacyApp({
      settings: { exports: { confirmation: 'reauth' }, erasure: { confirmation: 'code' } },
      before: (app) =>
        app.container.value(PrivacyReauthToken, { recentlyAuthenticated: () => true }),
    })
    await seed(fx)
    const exported = await fx.json('POST', '/api/privacy/requests', {
      actor: ADA,
      body: { kind: 'export' },
    })
    expect(exported.body['data']).toMatchObject({ status: 'ready' })
    await fx.json('POST', '/api/privacy/requests', { actor: ADA, body: { kind: 'erasure' } })
    expect((await confirmWithCode(fx, '2')).body['data']).toMatchObject({ status: 'scheduled' })
  })

  it('with re-auth exports, the download asks again', async () => {
    let fresh = true
    const fx = await privacyApp({
      settings: { exports: { confirmation: 'reauth' } },
      before: (app) =>
        app.container.value(PrivacyReauthToken, { recentlyAuthenticated: () => fresh }),
    })
    await seed(fx)
    await fx.json('POST', '/api/privacy/requests', { actor: ADA, body: { kind: 'export' } })
    const shown = await fx.json('GET', '/api/privacy/requests/1', { actor: ADA })
    const url = String((shown.body['data'] as { download_url: string }).download_url)
    fresh = false
    const refused = await fx.json('GET', url, { actor: ADA })
    expect(refused.status).toBe(403)
    expect(refused.body['code']).toBe('privacy_reauth_required')
    fresh = true
    expect((await fx.call('GET', url, { actor: ADA })).status).toBe(200)
  })
})

describe('the cleanup after an erasure', () => {
  it('is retried like a failed source when it fails, and never reads "completed" before it ran', async () => {
    const fx = await privacyApp({
      settings: { erasure: { coolingOffHours: 0 } },
      sources: [
        ...appSources(),
        definePrivacySource({
          name: 'breaks-cleanup',
          order: 5_000,
          collect: () => [],
          erase: {
            strategy: 'delete',
            // Runs last and leaves the requests table unusable for the cleanup that follows.
            run: async () => {
              await runWithoutTenant('test', () =>
                fx.connection.run(
                  unsafeRaw('test', sql`ALTER TABLE privacy_requests RENAME COLUMN user_id TO uid`),
                ),
              )
              return 0
            },
          },
        }),
      ],
    })
    await seed(fx)
    await fx.json('POST', '/api/privacy/requests', { actor: ADA, body: { kind: 'erasure' } })
    await confirmWithCode(fx, '1')
    const [row] = await fx.rows('privacy_requests')
    expect(row).toMatchObject({ status: 'scheduled' })
    expect(JSON.parse(String(row?.['report']))).toMatchObject({ error: 'cleanup_failed' })
    expect((await fx.rows('privacy_audit')).map((entry) => entry['event'])).not.toContain(
      'erasure.completed',
    )
  })
})

describe('a cleanup that fails partway, in another tenant', () => {
  it('keeps the subject on the erasure, retries, and completes everywhere afterwards', async () => {
    const { PrivacyTenantsToken } = await import('../src/tokens.ts')
    const { TENANT_B } = await import('./helpers/app.ts')
    // Literal in the trigger below: SQLite triggers can't take bound parameters.
    expect(TENANT_B).toBe('01937e2a-0000-7000-8000-00000000000b')
    const fx = await privacyApp({
      tenancy: true,
      settings: { erasure: { coolingOffHours: 0 } },
      before: (app) =>
        app.container.value(PrivacyTenantsToken, { tenantsOf: async () => [TENANT_A, TENANT_B] }),
    })
    await seed(fx, TENANT_A)
    const inA = actor('1', ['member'], TENANT_A)
    const inB = actor('1', ['member'], TENANT_B)
    // A ready export in team B, then the erasure from team A.
    await fx.json('POST', '/api/privacy/requests', { actor: inB, body: { kind: 'export' } })
    // Team B's request rows refuse to forget the user (a database failure there).
    const run = (statement: ReturnType<typeof sql>) =>
      runWithoutTenant('test', () => fx.connection.run(unsafeRaw('test', statement)))
    await run(
      sql`CREATE TRIGGER fail_b BEFORE UPDATE OF user_id ON privacy_requests WHEN OLD.tenant_id = '01937e2a-0000-7000-8000-00000000000b' BEGIN SELECT RAISE(ABORT, 'down'); END`,
    )
    await fx.json('POST', '/api/privacy/requests', { actor: inA, body: { kind: 'erasure' } })
    await confirmWithCode(fx, '2', inA)
    let rows = await fx.rows('privacy_requests')
    expect(rows.find((row) => row['id'] === 2)).toMatchObject({ status: 'scheduled', user_id: '1' })
    await run(sql`DROP TRIGGER fail_b`)
    fx.clock.advance(HOUR)
    await fx.inApp(() => fx.service().processDue(), TENANT_A)
    rows = await fx.rows('privacy_requests')
    expect(rows.map((row) => [row['id'], row['status'], row['user_id']])).toEqual([
      [1, 'cancelled', null],
      [2, 'completed', null],
    ])
    expect((await fx.rows('privacy_audit')).map((row) => row['event'])).toContain(
      'erasure.completed',
    )
  })
})

describe('privacy tables in a tenancy app', () => {
  it('without a tenant column, every request is refused (503, logged with a code)', async () => {
    const fx = await privacyApp({ tenancy: true, migrationTenancy: false })
    const answer = await fx.json('GET', '/api/privacy/requests', {
      actor: actor('1', ['member'], TENANT_A),
    })
    expect(answer.status).toBe(503)
    expect(
      fx.logger.entries.some(
        (entry) => entry.fields?.['code'] === 'privacy_tables_not_tenant_scoped',
      ),
    ).toBe(true)
    const admin = await fx.json('GET', '/api/privacy/admin/requests', {
      actor: actor('3', ['privacy-admin'], TENANT_A),
    })
    expect(admin.status).toBe(503)
  })
})

describe('erasure runs', () => {
  it('an erasure that has started (partial, waiting to retry) can no longer be cancelled', async () => {
    const fx = await privacyApp({
      settings: { erasure: { coolingOffHours: 0 } },
      sources: [
        ...appSources(),
        definePrivacySource({
          name: 'crm',
          collect: () => [],
          erase: {
            strategy: 'delete',
            run: () => {
              throw Object.assign(new Error('down'), { code: 'crm_down' })
            },
          },
        }),
      ],
    })
    await seed(fx)
    await fx.json('POST', '/api/privacy/requests', { actor: ADA, body: { kind: 'erasure' } })
    await confirmWithCode(fx, '1')
    expect((await fx.rows('privacy_requests'))[0]).toMatchObject({
      status: 'scheduled',
      run_attempts: 1,
    })
    const cancel = await fx.json('POST', '/api/privacy/requests/1/cancel', { actor: ADA })
    expect(cancel.status).toBe(409)
    const asAdmin = await fx.json('POST', '/api/privacy/admin/requests/1/cancel', { actor: ADMIN })
    expect(asAdmin.status).toBe(409)
  })

  it('a run that was taken over never writes "completed"', async () => {
    const fx = await privacyApp({
      settings: { erasure: { coolingOffHours: 0 } },
      config: { queue: { default: 'database' } },
      sources: [
        ...appSources(),
        definePrivacySource({
          name: 'takeover',
          collect: () => [],
          erase: {
            strategy: 'delete',
            // Another worker takes the request over while this run is busy.
            run: async () => {
              await runWithoutTenant('test', () =>
                fx.connection.run(
                  unsafeRaw('test', sql`UPDATE privacy_requests SET started_at = 1`),
                ),
              )
              return 0
            },
          },
        }),
      ],
    })
    await seed(fx)
    await fx.json('POST', '/api/privacy/requests', { actor: ADA, body: { kind: 'erasure' } })
    await confirmWithCode(fx, '1')
    expect(await fx.inApp(() => fx.service().runErasure('1'))).toBe('skipped')
    expect((await fx.rows('privacy_requests'))[0]).toMatchObject({ status: 'running' })
    expect((await fx.rows('privacy_audit')).map((row) => row['event'])).not.toContain(
      'erasure.completed',
    )
  })

  it('parallel wrong codes each count', async () => {
    const fx = await privacyApp({
      settings: { erasure: { maxAttempts: 3 }, rateLimits: { requests: 50 } },
    })
    await seed(fx)
    await fx.json('POST', '/api/privacy/requests', { actor: ADA, body: { kind: 'erasure' } })
    const wrong = () =>
      fx.json('POST', '/api/privacy/requests/1/confirm', {
        actor: ADA,
        body: { code: '0000000000' },
      })
    await Promise.all([wrong(), wrong(), wrong()])
    expect((await fx.rows('privacy_requests'))[0]).toMatchObject({
      status: 'cancelled',
      confirm_attempts: 3,
    })
  })
})

describe('the admin side', () => {
  it('asks the policy before looking a request up: existing and missing ids look the same', async () => {
    const fx = await privacyApp()
    await seed(fx)
    await fx.json('POST', '/api/privacy/requests', { actor: ADA, body: { kind: 'erasure' } })
    const outsider = actor('2')
    for (const path of ['/api/privacy/admin/requests/1', '/api/privacy/admin/requests/99']) {
      expect(
        (await fx.json('POST', `${path}/confirm`, { actor: outsider, body: { code: 'x' } })).status,
      ).toBe(403)
      expect((await fx.json('POST', `${path}/cancel`, { actor: outsider })).status).toBe(403)
    }
  })

  it('refuses code confirmation for an admin who is not a user (the code would go to someone else)', async () => {
    const fx = await privacyApp()
    await seed(fx)
    const service = { ...actor('3', ['privacy-admin']), type: 'service' } as never
    const answer = await fx.json('POST', '/api/privacy/admin/requests', {
      actor: service,
      body: { kind: 'erasure', user_id: '1' },
    })
    expect(answer.status).toBe(403)
    expect(fx.codes()).toEqual([])
  })

  it("a tenant admin's export says which sections it leaves out", async () => {
    const fx = await privacyApp({ tenancy: true })
    await seed(fx, TENANT_A)
    const adminA = actor('3', ['privacy-admin'], TENANT_A)
    await fx.json('POST', '/api/privacy/admin/requests', {
      actor: adminA,
      body: { kind: 'export', user_id: '1' },
    })
    const ada = actor('1', ['member'], TENANT_A)
    const shown = await fx.json('GET', '/api/privacy/requests/1', { actor: ada })
    const url = String((shown.body['data'] as { download_url: string }).download_url)
    const document = (await (await fx.call('GET', url, { actor: ada })).json()) as {
      sources: Record<string, unknown>
    }
    expect(document.sources['account']).toEqual({
      description: 'Your account.',
      scope: 'global',
      skipped: 'not_in_scope',
    })
  })

  it('tells the subject when an admin cancels their request', async () => {
    const sent: string[] = []
    const fx = await privacyApp({
      before: (app) => {
        app.container.value(NotificationManagerToken, {
          send: async (_to: unknown, notification: { constructor: { type?: string } }) => {
            sent.push(String(notification.constructor.type))
          },
        } as never)
      },
    })
    await seed(fx)
    await fx.json('POST', '/api/privacy/requests', { actor: ADA, body: { kind: 'erasure' } })
    await fx.json('POST', '/api/privacy/admin/requests/1/cancel', { actor: ADMIN })
    expect(sent).toContain('privacy-request-cancelled')
  })
})

describe('setup', () => {
  it('refuses an export disk that is served (has a url)', async () => {
    const filesystems = {
      default: 'local',
      disks: {
        local: { driver: 'local', root: 'storage/app/private' },
        cdn: { driver: 'local', root: 'storage/app/cdn', url: 'https://cdn.example.com' },
      },
    }
    await expect(
      privacyApp({ filesystems, settings: { exports: { disk: 'cdn' } } }),
    ).rejects.toThrow(/public disk/)
  })

  it('withdraws the second of two requests filed at once', async () => {
    const fx = await privacyApp({ config: { queue: { default: 'database' } } })
    await seed(fx)
    const post = () =>
      fx.json('POST', '/api/privacy/requests', { actor: ADA, body: { kind: 'export' } })
    const answers = await Promise.all([post(), post()])
    expect(answers.map((answer) => answer.status).sort()).toEqual([202, 409])
    const open = (await fx.rows('privacy_requests')).filter((row) => row['status'] !== 'cancelled')
    expect(open).toHaveLength(1)
  })
})
