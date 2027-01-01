/**
 * Row-level security on PostgreSQL (PGlite), as a non-owner runtime role (ADR-0007 rule 4): the
 * installer's tenant migration enables the RESTRICTIVE policy on all three tables, so SQL that
 * forgets the tenant (or names another one) sees and writes nothing outside the transaction's
 * tenant, and the whole flow (export, download, erasure with its direct statements, consent,
 * audit, prune) works under it.
 */
import { runWithoutTenant, sql, unsafeRaw } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import {
  actor,
  HOUR,
  type PrivacyApp,
  privacyApp,
  seed,
  TENANT_A,
  TENANT_B,
} from './helpers/app.ts'

async function rlsApp(settings?: Record<string, unknown>): Promise<PrivacyApp> {
  const fx = await privacyApp({
    engine: 'pglite',
    tenancy: true,
    runtimeRole: true,
    ...(settings === undefined ? {} : { settings }),
  })
  await seed(fx, TENANT_A)
  return fx
}

async function count(fx: PrivacyApp, table: string, tenant?: string): Promise<number> {
  const result = await fx.app.run(() =>
    runWithoutTenant('attack test', () =>
      fx.connection.run(
        unsafeRaw('attack test', sql`SELECT COUNT(*) AS n FROM ${sql.id(table)}`),
        tenant === undefined ? {} : { tenantId: tenant },
      ),
    ),
  )
  return Number(result.rows[0]?.['n'])
}

// Each test boots PGlite (real PostgreSQL in WebAssembly), migrates as the owner and runs a whole
// flow as a non-owner role. On a loaded machine (a shared laptop, a busy CI runner) that went past
// the suite's 30 s default (31.7 s once on framework 0.5.8), so these get more time. The longer
// timeout is for load, not for a slow code path.
describe('row-level security (PGlite, runtime role)', { timeout: 120_000 }, () => {
  it('exports, downloads, consents and erases per tenant under RLS', async () => {
    const fx = await rlsApp({
      erasure: { coolingOffHours: 0 },
      consent: { purposes: { newsletter: { version: '1', description: 'News' } } },
    })
    const who = await fx.connection.run(sql`SELECT current_user AS u`)
    expect(who.rows[0]?.['u']).toBe('app_runtime')
    const ada = actor('1', ['member'], TENANT_A)
    const created = await fx.json('POST', '/api/privacy/requests', {
      actor: ada,
      body: { kind: 'export' },
    })
    expect(created.status).toBe(202)
    const shown = await fx.json('GET', '/api/privacy/requests/1', { actor: ada })
    expect(shown.body['data']).toMatchObject({ status: 'ready' })
    const url = String((shown.body['data'] as { download_url: string }).download_url)
    const document = (await (await fx.call('GET', url, { actor: ada })).json()) as {
      sources: Record<string, { data: unknown }>
    }
    expect(document.sources['notes']?.data).toMatchObject([{ text: 'Ada private note' }])
    const consent = await fx.json('PUT', '/api/privacy/consents/newsletter', {
      actor: ada,
      body: { granted: true },
    })
    expect(consent.status).toBe(200)
    // Tenant B sees none of it.
    const inB = actor('1', ['member'], TENANT_B)
    expect((await fx.json('GET', '/api/privacy/requests/1', { actor: inB })).status).toBe(404)
    // Erasure: direct statements under RLS, with the tenant set.
    await fx.json('POST', '/api/privacy/requests', { actor: ada, body: { kind: 'erasure' } })
    const code = fx.codes()[0] ?? ''
    const done = await fx.json('POST', '/api/privacy/requests/2/confirm', {
      actor: ada,
      body: { code },
    })
    expect(done.body['data']).toMatchObject({ status: 'completed' })
    expect(await count(fx, 'notes', TENANT_A)).toBe(1)
    const consents = await fx.app.run(() =>
      runWithoutTenant('test', () =>
        fx.connection.run(unsafeRaw('test', sql`SELECT user_id FROM privacy_consents`), {
          tenantId: TENANT_A,
        }),
      ),
    )
    expect(String(consents.rows[0]?.['user_id'])).toMatch(/^p1_/)
    // The audit chain is intact under RLS, per tenant.
    const verified = await fx.inApp(() => fx.service().verifyAudit(), TENANT_A)
    expect(verified).toMatchObject({ ok: true })
    // Prune runs inside the tenant.
    fx.clock.advance(400 * 24 * HOUR)
    const pruned = await fx.inApp(() => fx.service().prune(TENANT_A), TENANT_A)
    expect(pruned.requests).toBe(2)
    expect(pruned.sources['notes']).toBe(1)
  })

  it('hides every row from SQL that names no tenant, and refuses writes into another tenant', async () => {
    const fx = await rlsApp()
    const ada = actor('1', ['member'], TENANT_A)
    await fx.json('POST', '/api/privacy/requests', { actor: ada, body: { kind: 'export' } })
    await fx.json('PUT', '/api/privacy/consents/newsletter', {
      actor: ada,
      body: { granted: true },
    })
    for (const table of ['privacy_requests', 'privacy_consents', 'privacy_audit']) {
      // RLS would show the runtime role no rows without a tenant, so framework 0.8 refuses the
      // statement instead of answering 0 (framework#188).
      await expect(count(fx, table)).rejects.toMatchObject({ code: 'tenant_bypass_blocked_by_rls' })
      expect(await count(fx, table, TENANT_B)).toBe(0)
      expect(await count(fx, table, TENANT_A)).toBeGreaterThan(0)
    }
    await expect(
      fx.app.run(() =>
        runWithoutTenant('attack test', () =>
          fx.connection.run(
            unsafeRaw(
              'attack test',
              sql`UPDATE privacy_requests SET status = 'cancelled' WHERE tenant_id = ${TENANT_A}`,
            ),
            { tenantId: TENANT_B },
          ),
        ),
      ),
    ).resolves.toMatchObject({ rowsAffected: 0 })
    await expect(
      fx.app.run(() =>
        runWithoutTenant('attack test', () =>
          fx.connection.run(
            unsafeRaw(
              'attack test',
              sql`INSERT INTO privacy_consents (tenant_id, user_type, user_id, purpose, granted, version, source, recorded_at) VALUES (${TENANT_A}, 'user', '1', 'newsletter', true, '2', 'self', 0)`,
            ),
            { tenantId: TENANT_B },
          ),
        ),
      ),
    ).rejects.toThrow()
  })

  it('runs the commands inside a named tenant', async () => {
    const fx = await rlsApp({ erasure: { coolingOffHours: 1 } })
    const ada = actor('1', ['member'], TENANT_A)
    await fx.json('POST', '/api/privacy/requests', { actor: ada, body: { kind: 'erasure' } })
    const code = fx.codes()[0] ?? ''
    await fx.json('POST', '/api/privacy/requests/1/confirm', { actor: ada, body: { code } })
    fx.clock.advance(2 * HOUR)
    const process = fx.app.commands.find(
      (command) => command.name === 'privacy:process',
    ) as unknown as {
      run(ctx: unknown): Promise<{ data: { erasures: number } }>
    }
    const lines: string[] = []
    const out = {
      success: (line: string) => lines.push(line),
      warn: (line: string) => lines.push(line),
    }
    // Without a tenant, the tenant tables are refused: a usage error (exit 2) with the fix in the
    // message, for every command that works per tenant, never "Unexpected error … report the
    // bug" (#30).
    // (privacy:prune without a tenant covers the global sources only, by design.)
    for (const name of ['privacy:process', 'privacy:audit-verify']) {
      const command = fx.app.commands.find((c) => c.name === name) as unknown as {
        run(ctx: unknown): Promise<unknown>
      }
      expect(await command.run({ flags: {}, out })).toEqual({
        data: { code: 'tenant_required' },
        exitCode: 2,
      })
      expect(lines.at(-1)).toMatch(/--tenant=<uuid> \(repeatable\)/)
      expect(lines.at(-1)).not.toMatch(/report the bug/)
    }
    expect((await process.run({ flags: { tenant: [TENANT_A] }, out })).data.erasures).toBe(1)
    expect(await count(fx, 'notes', TENANT_A)).toBe(1)
    expect(lines.at(-1)).toBe('Finished 0 export(s) and 1 erasure(s).')
  })
})
