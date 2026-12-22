/**
 * The HTTP API, attack-style: isolation between users, the admin side behind the policy, tenancy
 * (SQLite with a tenant column; RLS is in rls.test.ts), strict bodies and queries, rate limits,
 * consent, CSRF and response headers.
 */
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

const ADA = actor('1')
const BO = actor('2')
const ADMIN = actor('3', ['privacy-admin'])

async function create(fx: PrivacyApp, kind: string, who = ADA) {
  return fx.json('POST', '/api/privacy/requests', { actor: who, body: { kind } })
}

describe('isolation between users', () => {
  it("shows, cancels and confirms only one's own requests; everything else is the same 404", async () => {
    const fx = await privacyApp()
    await seed(fx)
    await create(fx, 'erasure')
    for (const [method, path] of [
      ['GET', '/api/privacy/requests/1'],
      ['POST', '/api/privacy/requests/1/cancel'],
      ['GET', '/api/privacy/requests/999'],
      ['GET', '/api/privacy/requests/abc'],
      ['GET', '/api/privacy/requests/01'],
    ] as const) {
      const answer = await fx.json(method, path, { actor: BO })
      expect(answer.status, `${method} ${path}`).toBe(404)
      expect(answer.body['code']).toBe('privacy_not_found')
    }
    expect((await fx.json('GET', '/api/privacy/requests', { actor: BO })).body['data']).toEqual([])
    const mine = await fx.json('GET', '/api/privacy/requests', { actor: ADA })
    expect((mine.body['data'] as unknown[]).length).toBe(1)
  })

  it('never takes a user from the body: naming one is an unknown member', async () => {
    const fx = await privacyApp()
    await seed(fx)
    const answer = await fx.json('POST', '/api/privacy/requests', {
      actor: ADA,
      body: { kind: 'export', user_id: '2' },
    })
    expect(answer.status).toBe(422)
    expect(answer.body['issues']).toMatchObject([{ path: ['user_id'], code: 'unknown_member' }])
    expect(await fx.rows('privacy_requests')).toEqual([])
  })

  it('answers 401 to guests on every route', async () => {
    const fx = await privacyApp()
    for (const [method, path] of [
      ['GET', '/api/privacy/requests'],
      ['POST', '/api/privacy/requests'],
      ['GET', '/api/privacy/requests/1'],
      ['POST', '/api/privacy/requests/1/confirm'],
      ['POST', '/api/privacy/requests/1/cancel'],
      ['GET', '/api/privacy/consents'],
      ['PUT', '/api/privacy/consents/newsletter'],
      ['GET', '/api/privacy/admin/requests'],
      ['POST', '/api/privacy/admin/requests'],
      ['GET', '/api/privacy/admin/requests/1'],
      ['POST', '/api/privacy/admin/requests/1/confirm'],
      ['POST', '/api/privacy/admin/requests/1/cancel'],
    ] as const) {
      const answer = await fx.json(method, path, method === 'GET' ? {} : { body: {} })
      expect(answer.status, `${method} ${path}`).toBe(401)
      expect(answer.body['code']).toBe('privacy_unauthenticated')
    }
  })
})

describe('the admin side', () => {
  it('is denied without the policy, and to users outside the policy (user 999)', async () => {
    const fx = await privacyApp()
    await seed(fx)
    expect((await fx.json('GET', '/api/privacy/admin/requests', { actor: ADA })).status).toBe(403)
    expect(
      (
        await fx.json('POST', '/api/privacy/admin/requests', {
          actor: ADA,
          body: { kind: 'export', user_id: '2' },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fx.json('POST', '/api/privacy/admin/requests', {
          actor: ADMIN,
          body: { kind: 'export', user_id: '999' },
        })
      ).status,
    ).toBe(403)
    expect(await fx.rows('privacy_requests')).toEqual([])
  })

  it('lists, shows and cancels requests, with the user named', async () => {
    const fx = await privacyApp()
    await seed(fx)
    await create(fx, 'export', ADA)
    await create(fx, 'erasure', BO)
    const list = await fx.json('GET', '/api/privacy/admin/requests?limit=1', { actor: ADMIN })
    expect(list.status).toBe(200)
    expect(list.body['data']).toMatchObject([
      { id: '2', kind: 'erasure', user: { type: 'user', id: '2' } },
    ])
    expect(list.body['next_cursor']).toBe('2')
    const next = await fx.json('GET', '/api/privacy/admin/requests?cursor=2', { actor: ADMIN })
    expect(next.body['data']).toMatchObject([{ id: '1' }])
    const failed = await fx.json('GET', '/api/privacy/admin/requests?status=failed', {
      actor: ADMIN,
    })
    expect(failed.body['data']).toEqual([])
    const cancelled = await fx.json('POST', '/api/privacy/admin/requests/2/cancel', {
      actor: ADMIN,
    })
    expect(cancelled.body['data']).toMatchObject({ status: 'cancelled' })
    expect(
      (await fx.json('POST', '/api/privacy/admin/requests/2/cancel', { actor: ADA })).status,
    ).toBe(403)
    expect((await fx.json('GET', '/api/privacy/admin/requests/77', { actor: ADMIN })).status).toBe(
      404,
    )
  })

  it('files an erasure for a user, confirmed by a code mailed to the admin', async () => {
    const fx = await privacyApp()
    await seed(fx)
    await fx.create('users', { name: 'Admin', email: 'admin@example.com' })
    const created = await fx.json('POST', '/api/privacy/admin/requests', {
      actor: ADMIN,
      body: { kind: 'erasure', user_id: 2 },
    })
    expect(created.status).toBe(202)
    expect(fx.mail?.sent[0]?.hasTo('admin@example.com')).toBe(true)
    const code = fx.codes()[0] ?? ''
    // The subject can see it, but can't confirm it (the code went to the admin).
    expect((await fx.json('GET', '/api/privacy/requests/1', { actor: BO })).status).toBe(200)
    const asBo = await fx.json('POST', '/api/privacy/requests/1/confirm', {
      actor: BO,
      body: { code },
    })
    expect(asBo.status).toBe(404)
    const other = actor('4', ['privacy-admin'])
    expect(
      (
        await fx.json('POST', '/api/privacy/admin/requests/1/confirm', {
          actor: other,
          body: { code },
        })
      ).status,
    ).toBe(403)
    const ok = await fx.json('POST', '/api/privacy/admin/requests/1/confirm', {
      actor: ADMIN,
      body: { code },
    })
    expect(ok.body['data']).toMatchObject({ status: 'scheduled', requested_by: 'admin' })
  })

  it('validates the admin body and query', async () => {
    const fx = await privacyApp()
    const bad = await fx.json('POST', '/api/privacy/admin/requests', {
      actor: ADMIN,
      body: { kind: 'delete', user_id: '../1' },
    })
    expect(bad.status).toBe(422)
    const missing = await fx.json('POST', '/api/privacy/admin/requests', {
      actor: ADMIN,
      body: { kind: 'export' },
    })
    expect(missing.body['issues']).toMatchObject([{ path: ['user_id'], code: 'required' }])
    for (const query of [
      'status=nope',
      'cursor=x',
      'limit=0',
      'limit=101',
      'limit=1&limit=2',
      'sort=id',
    ])
      expect(
        (await fx.json('GET', `/api/privacy/admin/requests?${query}`, { actor: ADMIN })).status,
        query,
      ).toBe(400)
  })
})

describe('tenancy (tenant column, ORM scope)', () => {
  it("keeps each tenant's requests apart, and a request without a team is refused", async () => {
    const fx = await privacyApp({ tenancy: true })
    await seed(fx, TENANT_A)
    const inA = actor('1', ['member'], TENANT_A)
    const inB = actor('1', ['member'], TENANT_B)
    expect((await create(fx, 'export', inA)).status).toBe(202)
    expect((await fx.json('GET', '/api/privacy/requests/1', { actor: inB })).status).toBe(404)
    expect((await fx.json('GET', '/api/privacy/requests', { actor: inB })).body['data']).toEqual([])
    // The same user can export in team B too: it holds none of team A's notes.
    const b = await create(fx, 'export', inB)
    const id = (b.body['data'] as { id: string }).id
    const shown = await fx.json('GET', `/api/privacy/requests/${id}`, { actor: inB })
    const url = String((shown.body['data'] as { download_url: string }).download_url)
    const document = (await (await fx.call('GET', url, { actor: inB })).json()) as {
      sources: Record<string, { data: unknown }>
    }
    expect(document.sources['notes']?.data).toEqual([])
    expect(document.sources['account']?.data).toMatchObject([{ name: 'Ada' }])
    const noTeam = await create(fx, 'export', ADA)
    expect(noTeam.status).toBe(403)
    expect(noTeam.body['code']).toBe('privacy_tenant_required')
    const adminB = actor('3', ['privacy-admin'], TENANT_B)
    const list = await fx.json('GET', '/api/privacy/admin/requests', { actor: adminB })
    expect((list.body['data'] as { id: string }[]).map((r) => r.id)).toEqual([id])
  })

  it("a tenant admin's erasure never touches the global account", async () => {
    const fx = await privacyApp({ tenancy: true, settings: { erasure: { coolingOffHours: 0 } } })
    await seed(fx, TENANT_A)
    await fx.create('users', { name: 'Admin', email: 'admin@example.com' })
    const adminA = actor('3', ['privacy-admin'], TENANT_A)
    await fx.json('POST', '/api/privacy/admin/requests', {
      actor: adminA,
      body: { kind: 'erasure', user_id: '1' },
    })
    const code = fx.codes()[0] ?? ''
    const ok = await fx.json('POST', '/api/privacy/admin/requests/1/confirm', {
      actor: adminA,
      body: { code },
    })
    expect(ok.body['data']).toMatchObject({ status: 'completed' })
    expect((await fx.rows('users')).map((user) => user['name'])).toEqual(['Ada', 'Bo', 'Admin'])
    expect((await fx.rows('notes')).map((note) => note['user_id'])).toEqual(['2'])
    const report = (ok.body['data'] as { report: { sources: { name: string; status: string }[] } })
      .report
    expect(report.sources.find((source) => source.name === 'account')?.status).toBe('skipped')
  })

  it("a user's own erasure reaches every tenant they belong to when the app says which", async () => {
    const { PrivacyTenantsToken } = await import('../src/tokens.ts')
    const fx = await privacyApp({
      tenancy: true,
      settings: { erasure: { coolingOffHours: 0 } },
      before: (app) =>
        app.container.value(PrivacyTenantsToken, { tenantsOf: async () => [TENANT_A, TENANT_B] }),
    })
    await seed(fx, TENANT_A)
    await fx.create('notes', { user_id: '1', text: 'in B', written_ms: 0 }, TENANT_B)
    const inA = actor('1', ['member'], TENANT_A)
    await create(fx, 'erasure', inA)
    const code = fx.codes()[0] ?? ''
    await fx.json('POST', '/api/privacy/requests/1/confirm', { actor: inA, body: { code } })
    expect((await fx.rows('notes')).map((note) => note['user_id'])).toEqual(['2'])
    expect((await fx.rows('users')).map((user) => user['name'])).toEqual(['Bo'])
  })
})

describe('bodies, queries and limits', () => {
  it('reads only small JSON objects with known members', async () => {
    const fx = await privacyApp({ settings: { rateLimits: { requests: 100 } } })
    await seed(fx)
    const text = await fx.call('POST', '/api/privacy/requests', {
      actor: ADA,
      raw: 'kind=export',
      headers: { 'content-type': 'text/plain' },
    })
    expect(text.status).toBe(415)
    const big = await fx.json('POST', '/api/privacy/requests', {
      actor: ADA,
      raw: JSON.stringify({ kind: 'x'.repeat(5_000) }),
    })
    expect(big.status).toBe(413)
    const proto = await fx.json('POST', '/api/privacy/requests', {
      actor: ADA,
      raw: '{"kind":"export","__proto__":{"admin":true}}',
    })
    expect(proto.status).toBe(422)
    expect(proto.body['issues']).toMatchObject([{ code: 'unknown_member' }])
    const kind = await fx.json('POST', '/api/privacy/requests', {
      actor: ADA,
      body: { kind: 'everything' },
    })
    expect(kind.body['issues']).toMatchObject([{ path: ['kind'], code: 'invalid_kind' }])
    const empty = await fx.json('POST', '/api/privacy/requests', { actor: ADA, body: {} })
    expect(empty.body['issues']).toMatchObject([{ path: ['kind'], code: 'required' }])
    const broken = await fx.json('POST', '/api/privacy/requests', { actor: ADA, raw: '{"kind":' })
    expect(broken.body['issues']).toMatchObject([{ code: 'invalid_json' }])
    const array = await fx.json('POST', '/api/privacy/requests', { actor: ADA, raw: '[]' })
    expect(array.body['issues']).toMatchObject([{ code: 'not_an_object' }])
  })

  it('limits requests per user per hour, across tenants, with Retry-After', async () => {
    const fx = await privacyApp({ settings: { rateLimits: { requests: 2 } } })
    await seed(fx)
    await create(fx, 'export')
    await fx.json('POST', '/api/privacy/requests/1/cancel', { actor: ADA })
    const third = await create(fx, 'export')
    expect(third.status).toBe(429)
    expect(Number(third.headers.get('retry-after'))).toBeGreaterThan(0)
    // Another user is unaffected; reads are not limited.
    expect((await create(fx, 'export', BO)).status).toBe(202)
    expect((await fx.json('GET', '/api/privacy/requests', { actor: ADA })).status).toBe(200)
  })

  it('needs CSRF for cookie-style unsafe requests (the api group)', async () => {
    const fx = await privacyApp()
    await seed(fx)
    const answer = await fx.call('POST', '/api/privacy/requests', {
      actor: ADA,
      body: { kind: 'export' },
      csrf: true,
      headers: { cookie: 'strutvane_session=abc' },
    })
    expect([403, 419]).toContain(answer.status)
  })

  it('answers with defensive headers and HTML-inert JSON', async () => {
    const fx = await privacyApp({
      settings: {
        consent: { purposes: { news: { version: '1', description: '<b>News</b> & more' } } },
      },
    })
    const response = await fx.call('GET', '/api/privacy/consents', { actor: ADA })
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    const text = await response.text()
    expect(text).not.toContain('<b>')
    expect(text).toContain('\\u003cb\\u003e')
  })

  it('answers 503 and logs codes only when the tables are missing', async () => {
    const fx = await privacyApp()
    const { runWithoutTenant, sql } = await import('@strutvane/framework/database')
    await runWithoutTenant('test', () => fx.connection.run(sql`DROP TABLE privacy_requests`))
    const answer = await fx.json('GET', '/api/privacy/requests', { actor: ADA })
    expect(answer.status).toBe(503)
    expect(answer.body['code']).toBe('privacy_unavailable')
    const entry = fx.logger.entries.find((e) => e.message === 'privacy: a request failed')
    expect(Object.keys(entry?.fields ?? {}).sort()).toEqual(['code', 'error'])
  })
})

describe('consent', () => {
  it('lists purposes, records grants and withdrawals, and asks again after a new version', async () => {
    const fx = await privacyApp()
    const list = await fx.json('GET', '/api/privacy/consents', { actor: ADA })
    expect(list.body['data']).toEqual([
      {
        purpose: 'newsletter',
        description: 'Product news by email',
        version: '2',
        granted: false,
        current: false,
        recorded_at: null,
        recorded_version: null,
      },
    ])
    const service = fx.service()
    expect(await fx.inApp(() => service.hasConsent(ADA, 'newsletter'))).toBe(false)
    const granted = await fx.json('PUT', '/api/privacy/consents/newsletter', {
      actor: ADA,
      body: { granted: true },
    })
    expect(granted.body['data']).toMatchObject({
      granted: true,
      current: true,
      recorded_version: '2',
    })
    expect(await fx.inApp(() => service.hasConsent(ADA, 'newsletter'))).toBe(true)
    expect(await fx.inApp(() => service.hasConsent(BO, 'newsletter'))).toBe(false)
    expect(await fx.inApp(() => service.hasConsent(null, 'newsletter'))).toBe(false)
    expect(await fx.inApp(() => service.hasConsent(ADA, 'other'))).toBe(false)
    fx.clock.advance(HOUR)
    await fx.json('PUT', '/api/privacy/consents/newsletter', {
      actor: ADA,
      body: { granted: false },
    })
    expect(await fx.inApp(() => service.hasConsent(ADA, 'newsletter'))).toBe(false)
    // History is append-only.
    expect((await fx.rows('privacy_consents')).map((row) => Boolean(row['granted']))).toEqual([
      true,
      false,
    ])
    // An old version's grant doesn't count.
    await fx.inApp(async () => {
      const { PrivacyStore } = await import('../src/store.ts')
      await new PrivacyStore().recordConsent('user', '2', {
        purpose: 'newsletter',
        granted: true,
        version: '1',
        source: 'self',
        recordedAt: fx.clock.now(),
      })
    })
    expect(await fx.inApp(() => service.hasConsent(BO, 'newsletter'))).toBe(false)
    const bo = await fx.json('GET', '/api/privacy/consents', { actor: BO })
    expect(bo.body['data']).toMatchObject([
      { granted: false, current: false, recorded_version: '1' },
    ])
  })

  it('refuses unknown purposes and non-boolean choices, and emits an event', async () => {
    const fx = await privacyApp()
    const { EventBusToken } = await import('@strutvane/framework/core')
    const seen: unknown[] = []
    fx.app.make(EventBusToken).on('privacy.consent.changed' as never, (event) => {
      seen.push((event as { payload: unknown }).payload)
    })
    for (const name of ['other', 'constructor', '__proto__'])
      expect(
        (
          await fx.json('PUT', `/api/privacy/consents/${name}`, {
            actor: ADA,
            body: { granted: true },
          })
        ).status,
      ).toBe(404)
    const bad = await fx.json('PUT', '/api/privacy/consents/newsletter', {
      actor: ADA,
      body: { granted: 'yes' },
    })
    expect(bad.body['issues']).toMatchObject([{ path: ['granted'], code: 'invalid_type' }])
    await fx.json('PUT', '/api/privacy/consents/newsletter', {
      actor: ADA,
      body: { granted: true },
    })
    expect(seen).toEqual([
      { userType: 'user', userId: '1', purpose: 'newsletter', granted: true, version: '2' },
    ])
  })

  it('limits consent changes per minute', async () => {
    const fx = await privacyApp({ settings: { rateLimits: { consents: 1 } } })
    await fx.json('PUT', '/api/privacy/consents/newsletter', {
      actor: ADA,
      body: { granted: true },
    })
    const second = await fx.json('PUT', '/api/privacy/consents/newsletter', {
      actor: ADA,
      body: { granted: false },
    })
    expect(second.status).toBe(429)
  })
})
