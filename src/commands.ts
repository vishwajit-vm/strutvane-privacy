/**
 * The package's commands (RFC §5, §6, §8):
 *
 * - `privacy:sources`: the inventory, every registered source with its scope, erasure strategy
 *   and retention;
 * - `privacy:process [--tenant=<uuid>…]`: run due exports and erasures (scheduled every 15
 *   minutes; the queue normally gets there first);
 * - `privacy:prune [--tenant=<uuid>…]`: retention (scheduled daily);
 * - `privacy:audit-verify [--tenant=<uuid>…]`: check the audit chain, exit 3 when it is broken.
 *
 * In a tenancy app the privacy tables are per tenant, the ORM refuses them outside a tenant, and
 * 0.4.2 has no way to list tenants (RFC §11 gap 6). So `--tenant=<uuid>` (repeatable) names the
 * tenants to work in; without it, a tenancy app gets a usage error (exit code 2) that says so, and an app without
 * tenancy works on everything.
 *
 * @module
 */
import type { AnyCommand } from '@strutvane/framework/console'
import { defineCommand, EXIT } from '@strutvane/framework/console'
import { runWithTenant } from '@strutvane/framework/database'
import { isTenantRequired } from './errors.ts'
import type { PrivacyService } from './service.ts'
import type { PrivacyRegistry } from './source.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Run work inside the app (its scope, so the ORM uses its connection). */
type Runner = <T>(work: () => Promise<T>) => Promise<T>

const TENANT_FLAG = {
  tenant: {
    type: 'string',
    multiple: true,
    description: 'Work inside this tenant (repeatable); needed under PostgreSQL row-level security',
  },
} as const

/**
 * Every command of the package.
 *
 * @example
 * for (const command of privacyCommands(() => service, () => registry, (work) => app.run(work))) app.addCommand(command)
 */
export function privacyCommands(
  service: () => PrivacyService,
  registry: () => PrivacyRegistry,
  run: Runner,
): readonly AnyCommand[] {
  return [
    defineCommand({
      name: 'privacy:sources',
      description: 'List the registered sources of personal data',
      details:
        'Every source the app and its packages registered on PrivacyRegistryToken, in erasure order, with its scope, erasure strategy and retention.',
      examples: ['node strut privacy:sources'],
      async run(ctx) {
        const sources = registry().list()
        const rows = sources.map((source) => [
          source.name,
          source.scope,
          source.erase.strategy,
          source.retention === undefined ? '-' : `${source.retention.days} days`,
          source.description,
        ])
        ctx.out.table(['Source', 'Scope', 'Erasure', 'Retention', 'Description'], rows)
        return {
          data: sources.map((source) => ({
            name: source.name,
            scope: source.scope,
            order: source.order,
            erase: source.erase.strategy,
            retention_days: source.retention?.days ?? null,
            description: source.description,
          })),
        }
      },
    }),
    defineCommand({
      name: 'privacy:process',
      description: 'Run due data exports and erasures',
      details:
        'Picks up exports and erasures whose job did not run (a queue outage, the sync queue, a worker that stopped). Scheduled every 15 minutes.',
      flags: TENANT_FLAG,
      examples: ['node strut privacy:process', 'node strut privacy:process --tenant=<uuid>'],
      async run(ctx) {
        const totals = { exports: 0, erasures: 0 }
        const usage = await perTenant(ctx.flags.tenant, run, async () => {
          const done = await service().processDue()
          totals.exports += done.exports
          totals.erasures += done.erasures
        })
        if (usage !== undefined) return usageError(ctx.out, usage)
        ctx.out.success(`Finished ${totals.exports} export(s) and ${totals.erasures} erasure(s).`)
        return { data: totals }
      },
    }),
    defineCommand({
      name: 'privacy:prune',
      description: 'Apply the retention rules of the privacy sources',
      details:
        "Runs each source's retention rule (retention.sources in config/privacy.ts overrides the days), deletes expired exports, cancels unconfirmed erasures whose code expired and deletes old finished requests. Scheduled daily.",
      flags: TENANT_FLAG,
      examples: ['node strut privacy:prune', 'node strut privacy:prune --tenant=<uuid>'],
      async run(ctx) {
        const totals = {
          sources: {} as Record<string, number>,
          exportsExpired: 0,
          codesExpired: 0,
          requests: 0,
        }
        const usage = await perTenant(ctx.flags.tenant, run, async (tenant) => {
          const counts = await service().prune(tenant)
          for (const [name, count] of Object.entries(counts.sources))
            totals.sources[name] = (totals.sources[name] ?? 0) + count
          totals.exportsExpired += counts.exportsExpired
          totals.codesExpired += counts.codesExpired
          totals.requests += counts.requests
        })
        if (usage !== undefined) return usageError(ctx.out, usage)
        const pruned = Object.values(totals.sources).reduce((sum, count) => sum + count, 0)
        ctx.out.success(
          `Pruned ${pruned} source record(s), ${totals.exportsExpired} expired export(s), ${totals.codesExpired} expired confirmation(s) and ${totals.requests} old request(s).`,
        )
        return { data: totals }
      },
    }),
    defineCommand({
      name: 'privacy:audit-verify',
      description: 'Check that the privacy audit chain is intact',
      details:
        'Recomputes every row of privacy_audit in order. Exit code 3 names the first row that was changed, removed or reordered. It prints the head (last row and hash): rows cut off the end leave a shorter chain that still verifies, so keep the head somewhere else and compare.',
      flags: TENANT_FLAG,
      examples: [
        'node strut privacy:audit-verify',
        'node strut privacy:audit-verify --tenant=<uuid>',
      ],
      async run(ctx) {
        const results: Record<string, unknown>[] = []
        let broken = false
        const usage = await perTenant(ctx.flags.tenant, run, async (tenant) => {
          const result = await service().verifyAudit()
          results.push({ tenant: tenant ?? null, ...result })
          const where = tenant === undefined ? '' : ` (tenant ${tenant})`
          if (result.ok)
            ctx.out.success(
              `The audit chain is intact${where}: ${result.rows} row(s)${result.head === null ? '' : `, head ${result.head.seq} ${result.head.hash}`}. Keep the head elsewhere: a shorter chain also verifies.`,
            )
          else {
            broken = true
            ctx.out.warn(
              `The audit chain is broken at row ${result.brokenAt}${where} (${result.reason}): rows were changed, removed or reordered.`,
            )
          }
        })
        if (usage !== undefined) return usageError(ctx.out, usage)
        return broken ? { data: results, exitCode: 3 } : { data: results }
      },
    }),
  ]
}

/** The usage problems of the `--tenant` flag: a mistake in the command line, never a bug. */
const USAGE = {
  tenant_required:
    'The privacy tables are kept per tenant in this app: name the tenants with --tenant=<uuid> (repeatable), for example node strut privacy:audit-verify --tenant=<uuid>.',
  tenant_invalid: '--tenant must be a tenant id (a UUID), for example --tenant=<uuid>.',
} as const

/** A usage problem's stable code (the `--json` envelope's `data.code`). */
type UsageCode = keyof typeof USAGE

/**
 * Report a usage problem the way the framework's own commands do: the fix on one line and exit
 * code 2. Thrown instead, it reached the CLI as "Unexpected error … report the bug" (exit 1),
 * which sent users to file a bug for a missing flag (strutvane-privacy#30).
 */
function usageError(
  out: { warn(line: string): void },
  code: UsageCode,
): { readonly data: { readonly code: UsageCode }; readonly exitCode: typeof EXIT.USAGE } {
  out.warn(USAGE[code])
  return { data: { code }, exitCode: EXIT.USAGE }
}

/**
 * Run `work` once (no `--tenant`) or in each named tenant. Resolves a usage code instead of
 * running anything when the flag is malformed, or when a tenancy app needs `--tenant` (the ORM
 * refuses tenant tables outside a tenant: fail closed).
 */
async function perTenant(
  flag: unknown,
  run: Runner,
  work: (tenant: string | undefined) => Promise<void>,
): Promise<UsageCode | undefined> {
  const tenants = tenantList(flag)
  if (tenants === undefined) return 'tenant_invalid'
  return run(async (): Promise<UsageCode | undefined> => {
    if (tenants.length === 0) {
      try {
        await work(undefined)
      } catch (error) {
        if (isTenantRequired(error)) return 'tenant_required'
        throw error
      }
      return undefined
    }
    for (const tenant of tenants) await runWithTenant(tenant, () => work(tenant))
    return undefined
  })
}

/** The `--tenant` values, lowercased, or `undefined` when one is not a UUID. */
function tenantList(value: unknown): string[] | undefined {
  const list: readonly unknown[] = value === undefined ? [] : Array.isArray(value) ? value : [value]
  const tenants: string[] = []
  for (const tenant of list) {
    if (typeof tenant !== 'string' || !UUID.test(tenant)) return undefined
    tenants.push(tenant.toLowerCase())
  }
  return tenants
}
