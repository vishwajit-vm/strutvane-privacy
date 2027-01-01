/**
 * Erasure end to end, attack-style: confirmation by a mailed code (wrong, expired, reused,
 * another request's), re-authentication, the cooling-off period and its cancellation, the run
 * itself (only the subject's rows, no model events, pseudonymised consents, a cleared request),
 * and the failure paths: a source that throws (other sources still run; reported as partial,
 * retried, then failed, never "completed"), a mail that can't be sent.
 */
import { EventBusToken } from '@strutvane/framework/core'
import { describe, expect, it } from 'vitest'
import { PrivacyReauthToken } from '../src/confirm.ts'
import { definePrivacySource } from '../src/source.ts'
import { actor, appSources, HOUR, type PrivacyApp, privacyApp, seed } from './helpers/app.ts'

const ADA = actor('1')
const BO = actor('2')

async function askErasure(fx: PrivacyApp, who = ADA): Promise<{ id: string; code: string }> {
  const created = await fx.json('POST', '/api/privacy/requests', {
    actor: who,
    body: { kind: 'erasure' },
  })
  expect(created.status).toBe(202)
  const data = created.body['data'] as { id: string; status: string }
  expect(data.status).toBe('awaiting_confirmation')
  const code = fx.codes().at(-1)
  if (code === undefined) throw new Error('no code was mailed')
  return { id: data.id, code }
}

async function confirm(fx: PrivacyApp, id: string, code: string, who = ADA) {
  return fx.json('POST', `/api/privacy/requests/${id}/confirm`, { actor: who, body: { code } })
}

describe('erasure: confirmation', () => {
  it('mails a code to the user, and nothing is scheduled without it', async () => {
    const fx = await privacyApp()
    await seed(fx)
    const { id } = await askErasure(fx)
    const sent = fx.mail?.sent ?? []
    expect(sent).toHaveLength(1)
    expect(sent[0]?.hasTo('ada@example.com')).toBe(true)
    // The code is stored hashed only.
    const [row] = await fx.rows('privacy_requests')
    expect(String(row?.['confirm_hash'])).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(row)).not.toContain(fx.codes()[0] ?? 'none')
    // Time passes, the processor runs: an unconfirmed erasure never runs.
    fx.clock.advance(200 * HOUR)
    await fx.inApp(() => fx.service().processDue())
    expect((await fx.rows('notes')).map((note) => note['user_id'])).toEqual(['1', '2'])
    const shown = await fx.json('GET', `/api/privacy/requests/${id}`, { actor: ADA })
    expect(shown.body['data']).toMatchObject({ status: 'awaiting_confirmation' })
  })

  it('refuses wrong codes, cancels after the last allowed try, and accepts no code afterwards', async () => {
    const fx = await privacyApp({ settings: { erasure: { maxAttempts: 3 } } })
    await seed(fx)
    const { id, code } = await askErasure(fx)
    for (const wrong of ['0000000000', 'not a code', code.slice(0, 9)]) {
      const answer = await confirm(fx, id, wrong)
      expect(answer.status).toBe(422)
      expect(answer.body['code']).toBe('privacy_confirmation_failed')
    }
    const shown = await fx.json('GET', `/api/privacy/requests/${id}`, { actor: ADA })
    expect(shown.body['data']).toMatchObject({ status: 'cancelled' })
    const late = await confirm(fx, id, code)
    expect(late.status).toBe(409)
  })

  it('refuses an expired code and cancels the request', async () => {
    const fx = await privacyApp()
    await seed(fx)
    const { id, code } = await askErasure(fx)
    fx.clock.advance(31 * 60_000)
    expect((await confirm(fx, id, code)).status).toBe(422)
    const shown = await fx.json('GET', `/api/privacy/requests/${id}`, { actor: ADA })
    expect(shown.body['data']).toMatchObject({ status: 'cancelled' })
  })

  it("never confirms with another request's code or as another user", async () => {
    const fx = await privacyApp()
    await seed(fx)
    const ada = await askErasure(fx, ADA)
    const bo = await askErasure(fx, BO)
    // Ada's code on Bo's request, and Bo trying Ada's request with Ada's code.
    expect((await confirm(fx, bo.id, ada.code, BO)).status).toBe(422)
    expect((await confirm(fx, ada.id, ada.code, BO)).status).toBe(404)
    expect((await confirm(fx, ada.id, ada.code)).status).toBe(200)
  })

  it('accepts the code in any case, with spaces and dashes, and only once', async () => {
    const fx = await privacyApp()
    await seed(fx)
    const { id, code } = await askErasure(fx)
    const typed = `${code.slice(0, 5).toLowerCase()}-${code.slice(5)} `
    const ok = await confirm(fx, id, typed)
    expect(ok.status).toBe(200)
    expect(ok.body['data']).toMatchObject({
      status: 'scheduled',
      scheduled_for: new Date(fx.clock.now() + 72 * HOUR).toISOString(),
    })
    expect((await confirm(fx, id, code)).status).toBe(409)
  })

  it('needs a code member, as a string', async () => {
    const fx = await privacyApp()
    await seed(fx)
    const { id } = await askErasure(fx)
    const none = await fx.json('POST', `/api/privacy/requests/${id}/confirm`, { actor: ADA })
    expect(none.status).toBe(422)
    expect(none.body['issues']).toMatchObject([{ path: ['code'], code: 'required' }])
    const number = await fx.json('POST', `/api/privacy/requests/${id}/confirm`, {
      actor: ADA,
      body: { code: 12 },
    })
    expect(number.body['issues']).toMatchObject([{ code: 'invalid_code' }])
  })

  it('cancels and answers 503 when the code can not be mailed (no address)', async () => {
    const fx = await privacyApp()
    await fx.create('users', { name: 'Cy', email: null })
    const answer = await fx.json('POST', '/api/privacy/requests', {
      actor: actor('1'),
      body: { kind: 'erasure' },
    })
    expect(answer.status).toBe(503)
    const [row] = await fx.rows('privacy_requests')
    expect(row).toMatchObject({ status: 'cancelled', confirm_hash: null })
  })

  it('reauth mode: refuses without a fresh sign-in and schedules with one', async () => {
    let fresh = false
    const fx = await privacyApp({
      settings: { erasure: { confirmation: 'reauth' } },
      before: (app) => {
        app.container.value(PrivacyReauthToken, { recentlyAuthenticated: () => fresh })
      },
    })
    await seed(fx)
    const refused = await fx.json('POST', '/api/privacy/requests', {
      actor: ADA,
      body: { kind: 'erasure' },
    })
    expect(refused.status).toBe(403)
    expect(refused.body['code']).toBe('privacy_reauth_required')
    expect(await fx.rows('privacy_requests')).toEqual([])
    fresh = true
    const accepted = await fx.json('POST', '/api/privacy/requests', {
      actor: ADA,
      body: { kind: 'erasure' },
    })
    expect(accepted.body['data']).toMatchObject({ status: 'scheduled' })
    expect(fx.codes()).toEqual([])
  })

  it('reauth mode: a check that throws or answers something truthy but not true refuses', async () => {
    for (const check of [
      () => {
        throw new Error('boom')
      },
      () => 'yes' as unknown as boolean,
    ]) {
      const fx = await privacyApp({
        settings: { erasure: { confirmation: 'reauth' } },
        before: (app) => app.container.value(PrivacyReauthToken, { recentlyAuthenticated: check }),
      })
      await seed(fx)
      const refused = await fx.json('POST', '/api/privacy/requests', {
        actor: ADA,
        body: { kind: 'erasure' },
      })
      expect(refused.status).toBe(403)
    }
  })

  it('reauth mode without a bound check fails the boot', async () => {
    await expect(privacyApp({ settings: { erasure: { confirmation: 'reauth' } } })).rejects.toThrow(
      /PrivacyReauthToken/,
    )
  })
})

describe('erasure: cooling-off and the run', () => {
  it('waits for the cooling-off period, erases only the subject, then forgets them', async () => {
    const fx = await privacyApp()
    await seed(fx)
    const events: string[] = []
    fx.app.make(EventBusToken).on('note.deleted' as never, () => {
      events.push('note.deleted')
    })
    await fx.json('PUT', '/api/privacy/consents/newsletter', {
      actor: ADA,
      body: { granted: true },
    })
    const { id, code } = await askErasure(fx)
    await confirm(fx, id, code)
    // Due in 72 hours: not before.
    fx.clock.advance(71 * HOUR)
    await fx.inApp(() => fx.service().processDue())
    expect((await fx.rows('notes')).length).toBe(2)
    fx.clock.advance(2 * HOUR)
    const done = await fx.inApp(() => fx.service().processDue())
    expect(done).toEqual({ exports: 0, erasures: 1 })
    expect((await fx.rows('notes')).map((note) => note['user_id'])).toEqual(['2'])
    expect((await fx.rows('users')).map((user) => user['name'])).toEqual(['Bo'])
    // No model events: an activity log must not receive the erased values.
    expect(events).toEqual([])
    // Consent proof kept, pseudonymised.
    const [consent] = await fx.rows('privacy_consents')
    expect(String(consent?.['user_id'])).toMatch(/^p1_/)
    expect(consent?.['user_id']).toBe(fx.service().privacyRef('user', '1'))
    // The request keeps only the pseudonym, and reports what happened (names and counts).
    const [request] = await fx.rows('privacy_requests')
    expect(request).toMatchObject({ status: 'completed', user_id: null, requester_id: null })
    const report = JSON.parse(String(request?.['report'])) as { sources: unknown[] }
    expect(report.sources).toEqual([
      { name: 'notes', status: 'erased', strategy: 'delete', count: 1 },
      { name: 'privacy.consents', status: 'erased', strategy: 'pseudonymise', count: 1 },
      {
        name: 'privacy.requests',
        status: 'retained',
        strategy: 'retain',
        reason: expect.any(String),
      },
      // No package handles the privacy.erase hook in this app: nothing to remove.
      { name: 'privacy.packages', status: 'erased', strategy: 'delete', count: 0 },
      { name: 'account', status: 'erased', strategy: 'delete', count: 1 },
    ])
    // Running it again is a no-op.
    expect(await fx.inApp(() => fx.service().runErasure(id))).toBe('skipped')
  })

  it('can be cancelled during the cooling-off period, and then never runs', async () => {
    const fx = await privacyApp()
    await seed(fx)
    const { id, code } = await askErasure(fx)
    await confirm(fx, id, code)
    const cancelled = await fx.json('POST', `/api/privacy/requests/${id}/cancel`, { actor: ADA })
    expect(cancelled.body['data']).toMatchObject({ status: 'cancelled' })
    fx.clock.advance(100 * HOUR)
    await fx.inApp(() => fx.service().processDue())
    expect((await fx.rows('notes')).length).toBe(2)
    expect(
      (await fx.json('POST', `/api/privacy/requests/${id}/cancel`, { actor: ADA })).status,
    ).toBe(409)
  })

  it('runs at once with a cooling-off of 0 (the job, on the sync queue)', async () => {
    const fx = await privacyApp({ settings: { erasure: { coolingOffHours: 0 } } })
    await seed(fx)
    const { id, code } = await askErasure(fx)
    await confirm(fx, id, code)
    const shown = await fx.rows('privacy_requests')
    expect(shown[0]).toMatchObject({ status: 'completed' })
    expect((await fx.rows('notes')).map((note) => note['user_id'])).toEqual(['2'])
    expect(id).toBe('1')
  })

  it('reports a partial erasure when a source throws: the others still run, it retries, then fails', async () => {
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
              throw Object.assign(new Error('crm says no for ada@example.com'), {
                code: 'crm_down',
              })
            },
          },
        }),
      ],
    })
    await seed(fx)
    const { id, code } = await askErasure(fx)
    await confirm(fx, id, code)
    let [request] = await fx.rows('privacy_requests')
    // Not completed: back to scheduled for a retry, with the partial report.
    expect(request).toMatchObject({ status: 'scheduled', run_attempts: 1 })
    const report = JSON.parse(String(request?.['report'])) as {
      error: string
      sources: { name: string; status: string }[]
    }
    expect(report.error).toBe('partial_erasure')
    expect(report.sources.find((source) => source.name === 'crm')).toMatchObject({
      status: 'failed',
      error: 'crm_down',
    })
    expect(report.sources.find((source) => source.name === 'notes')?.status).toBe('erased')
    expect((await fx.rows('notes')).map((note) => note['user_id'])).toEqual(['2'])
    for (let run = 0; run < 2; run += 1) {
      fx.clock.advance(HOUR)
      await fx.inApp(() => fx.service().processDue())
    }
    ;[request] = await fx.rows('privacy_requests')
    expect(request).toMatchObject({ status: 'failed', run_attempts: 3 })
    // The user id stays (the erasure isn't done), the audit says it failed, nothing says completed.
    expect(request?.['user_id']).toBe('1')
    const audit = await fx.rows('privacy_audit')
    expect(audit.map((row) => row['event'])).toContain('erasure.failed')
    expect(audit.map((row) => row['event'])).not.toContain('erasure.completed')
    expect(JSON.stringify(fx.logger.entries)).not.toContain('ada@example.com')
  })

  it('takes over a run whose worker went quiet', async () => {
    const fx = await privacyApp()
    await seed(fx)
    const { id, code } = await askErasure(fx)
    await confirm(fx, id, code)
    fx.clock.advance(73 * HOUR)
    // A worker claimed it and died.
    await fx.inApp(async () => {
      const store = (await import('../src/store.ts')).PrivacyStore
      await new store().transition(id, ['scheduled'], {
        status: 'running',
        started_at: fx.clock.now(),
      })
    })
    await fx.inApp(() => fx.service().processDue())
    expect((await fx.rows('privacy_requests'))[0]).toMatchObject({ status: 'running' })
    fx.clock.advance(31 * 60_000)
    await fx.inApp(() => fx.service().processDue())
    expect((await fx.rows('privacy_requests'))[0]).toMatchObject({ status: 'completed' })
  })

  it('needs a subject: other actor types may not file requests', async () => {
    const fx = await privacyApp()
    const service = { ...actor('svc-1'), type: 'service' } as never
    const answer = await fx.json('POST', '/api/privacy/requests', {
      actor: service,
      body: { kind: 'erasure' },
    })
    expect(answer.status).toBe(403)
  })
})
