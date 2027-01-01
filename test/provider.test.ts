/**
 * The provider in a real booted Application: bindings and routes, switched off, boot failures
 * (bad config, an unknown or public export disk), the commands and the schedule, notifications
 * and the queue fallback.
 */
import { NotificationManagerToken } from '@strutvane/framework'
import { describe, expect, it } from 'vitest'
import { ERASE_JOB, EXPORT_JOB, PrivacyServiceProvider } from '../src/provider.ts'
import { PrivacyService } from '../src/service.ts'
import { PrivacyRegistry, PrivacyRegistryToken } from '../src/source.ts'
import { PrivacyToken } from '../src/tokens.ts'
import { actor, privacyApp, seed } from './helpers/app.ts'

type AnyCommand = { name: string; run(ctx: unknown): Promise<{ data: unknown; exitCode?: number }> }

function command(fx: Awaited<ReturnType<typeof privacyApp>>, name: string): AnyCommand {
  const found = fx.app.commands.find((c) => c.name === name)
  if (found === undefined) throw new Error(`${name} is not registered`)
  return found as unknown as AnyCommand
}

describe('PrivacyServiceProvider', () => {
  it('binds the service and the registry with the built-in sources', async () => {
    const fx = await privacyApp()
    expect(fx.app.make(PrivacyToken)).toBeInstanceOf(PrivacyService)
    const registry = fx.app.make(PrivacyRegistryToken)
    expect(registry).toBeInstanceOf(PrivacyRegistry)
    expect(registry.list().map((source) => source.name)).toEqual([
      'notes',
      'privacy.consents',
      'privacy.requests',
      'privacy.packages',
      'account',
    ])
    expect(EXPORT_JOB).toBe('privacy.export')
    expect(ERASE_JOB).toBe('privacy.erase')
    expect(new PrivacyServiceProvider().settings).toBeUndefined()
  })

  it('serves nothing when disabled, but keeps the registry for other providers', async () => {
    const fx = await privacyApp({ settings: { enabled: false } })
    expect(fx.app.container.has(PrivacyToken)).toBe(false)
    expect(fx.app.container.has(PrivacyRegistryToken)).toBe(true)
    expect((await fx.call('GET', '/api/privacy/requests', { actor: actor('1') })).status).toBe(404)
    expect(fx.app.commands.some((c) => c.name.startsWith('privacy:'))).toBe(false)
  })

  it('works without a config file and mounts under a configured path', async () => {
    const plain = await privacyApp({ settings: null })
    expect(
      (await plain.json('GET', '/api/privacy/consents', { actor: actor('1') })).body['data'],
    ).toEqual([])
    const moved = await privacyApp({ settings: { path: '/api/gdpr' } })
    expect((await moved.json('GET', '/api/gdpr/requests', { actor: actor('1') })).status).toBe(200)
  })

  it('fails the boot on a bad config, an unknown disk and a public disk', async () => {
    await expect(privacyApp({ settings: { exprots: {} } })).rejects.toThrow(
      /unknown setting "exprots"/,
    )
    await expect(privacyApp({ settings: { exports: { disk: 'nowhere' } } })).rejects.toThrow(
      /doesn't define/,
    )
    const filesystems = {
      default: 'local',
      disks: {
        local: { driver: 'local', root: 'storage/app/private' },
        shared: {
          driver: 'local',
          root: 'storage/app/public',
          visibility: 'public',
          url: '/storage',
        },
      },
    }
    await expect(
      privacyApp({ filesystems, settings: { exports: { disk: 'shared' } } }),
    ).rejects.toThrow(/public disk/)
  })

  it('registers the commands and schedules process and prune', async () => {
    const fx = await privacyApp()
    const names = fx.app.commands.map((c) => c.name).filter((name) => name.startsWith('privacy:'))
    expect(names.sort()).toEqual([
      'privacy:audit-verify',
      'privacy:process',
      'privacy:prune',
      'privacy:sources',
    ])
    const entries: { name: string; when: string }[] = []
    const schedule = {
      command(name: string) {
        const entry = { name, when: '' }
        entries.push(entry)
        return {
          everyFifteenMinutes() {
            entry.when = '15m'
            return this
          },
          daily() {
            entry.when = 'daily'
            return this
          },
        }
      },
    }
    for (const definition of fx.app.schedules) definition(schedule as never, {} as never)
    expect(entries).toEqual([
      { name: 'privacy:process', when: '15m' },
      { name: 'privacy:prune', when: 'daily' },
    ])
  })

  it('with tenancy on, schedules only the (global) prune, and warns how to schedule the rest', async () => {
    const fx = await privacyApp({ tenancy: true })
    const names: string[] = []
    const schedule = {
      command(name: string) {
        names.push(name)
        return { everyFifteenMinutes: () => undefined, daily: () => undefined }
      },
    }
    for (const definition of fx.app.schedules) definition(schedule as never, {} as never)
    expect(names).toEqual(['privacy:prune'])
    expect(fx.logger.messages('warn')).toEqual(
      expect.arrayContaining([
        'privacy: schedule privacy:process and privacy:prune per tenant',
        'privacy: a user erasure reaches only the team it was asked in',
      ]),
    )
    // The run without a tenant prunes global sources only, and doesn't fail.
    const out = { success: () => undefined }
    const result = await command(fx, 'privacy:prune').run({ flags: {}, out })
    expect(result.data).toMatchObject({ exportsExpired: 0, requests: 0 })
  })

  it('privacy:sources lists the inventory; prune and process report counts; bad tenants are refused', async () => {
    const fx = await privacyApp()
    await seed(fx)
    const rows: string[][] = []
    const lines: string[] = []
    const out = {
      table: (_headers: readonly string[], body: readonly (readonly string[])[]) =>
        rows.push(...body.map((row) => [...row])),
      success: (line: string) => lines.push(line),
      warn: (line: string) => lines.push(line),
    }
    const sources = await command(fx, 'privacy:sources').run({ flags: {}, out })
    expect(rows.map((row) => row.slice(0, 4))).toEqual([
      ['notes', 'tenant', 'delete', '30 days'],
      ['privacy.consents', 'tenant', 'pseudonymise', '-'],
      ['privacy.requests', 'tenant', 'retain', '-'],
      ['privacy.packages', 'global', 'delete', '-'],
      ['account', 'global', 'delete', '-'],
    ])
    expect(sources.data).toHaveLength(5)
    const prune = await command(fx, 'privacy:prune').run({ flags: {}, out })
    expect(prune.data).toMatchObject({ sources: { notes: 0 }, exportsExpired: 0 })
    expect(lines.at(-1)).toMatch(/^Pruned 0 source record/)
    const processed = await command(fx, 'privacy:process').run({ flags: {}, out })
    expect(processed.data).toEqual({ exports: 0, erasures: 0 })
    // A malformed --tenant is a usage error (exit 2) with the fix, never a crash (#30).
    const bad = await command(fx, 'privacy:prune').run({ flags: { tenant: 'not-a-uuid' }, out })
    expect(bad).toEqual({ data: { code: 'tenant_invalid' }, exitCode: 2 })
    expect(lines.at(-1)).toMatch(/--tenant must be a tenant id \(a UUID\)/)
  })
})

describe('the queue fallback and notifications', () => {
  it('keeps a request due when the job can not be queued, and privacy:process runs it', async () => {
    // The database queue without its tables: every dispatch fails.
    const fx = await privacyApp({ config: { queue: { default: 'database' } } })
    await seed(fx)
    const created = await fx.json('POST', '/api/privacy/requests', {
      actor: actor('1'),
      body: { kind: 'export' },
    })
    expect(created.status).toBe(202)
    expect(created.body['data']).toMatchObject({ status: 'pending' })
    expect(fx.logger.messages('warn')).toContain('privacy: a job could not be queued')
    const out = { success: () => undefined }
    const processed = await command(fx, 'privacy:process').run({ flags: {}, out })
    expect(processed.data).toEqual({ exports: 1, erasures: 0 })
    const shown = await fx.json('GET', '/api/privacy/requests/1', { actor: actor('1') })
    expect(shown.body['data']).toMatchObject({ status: 'ready' })
  })

  it('tells the user when the export is ready (database channel, pointers only)', async () => {
    const sent: unknown[] = []
    const fx = await privacyApp({
      before: (app) => {
        app.container.value(NotificationManagerToken, {
          send: async (
            notifiables: readonly unknown[],
            notification: { data: unknown; constructor: { type?: string } },
          ) => {
            sent.push({
              to: notifiables,
              type: (notification.constructor as { type?: string }).type,
              data: notification.data,
            })
          },
        } as never)
      },
    })
    await seed(fx)
    await fx.json('POST', '/api/privacy/requests', { actor: actor('1'), body: { kind: 'export' } })
    expect(sent).toHaveLength(1)
    expect(JSON.stringify(sent)).toContain('"request_id":"1"')
    expect(JSON.stringify(sent)).not.toContain('Ada')
  })
})
