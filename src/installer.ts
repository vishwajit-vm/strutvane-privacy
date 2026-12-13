/**
 * `@strutvane/privacy/installer`: what `node strut install:privacy` (and `node strut add privacy`)
 * does to an app. Declared in package.json `strutvane.installer`.
 *
 * Install:
 * 1. writes `config/privacy.ts`, `app/policies/privacy-request.policy.ts` (deny-all admin
 *    policy) and `app/providers/privacy-sources.provider.ts` (the app's sources: the account)
 *    (never overwriting yours);
 * 2. writes the `create_privacy_tables` migration (fixed name: installing twice never makes a
 *    second copy), with the tenant column when the app has tenancy (`--tenancy` /
 *    `--no-tenancy`, else `config/tenancy.ts` saying `enabled: true`);
 * 3. adds `PRIVACY_ENABLED`, `PRIVACY_EXPORT_DISK` and `PRIVACY_COOLING_OFF_HOURS` to `.env` and
 *    `.env.example`;
 * 4. lists `PrivacyServiceProvider` and the app's `PrivacySourcesProvider` in
 *    `bootstrap/providers.ts` and `privacy` in `config/index.ts` (the devkit's `AppPatcher`: a
 *    file it doesn't recognise is left alone and the lines to add are printed);
 * 5. prints what's left, and that this is not legal advice.
 *
 * Every step is idempotent and independent of other packages, so the install order never changes
 * the result (ECOSYSTEM rule 3).
 *
 * Uninstall removes the provider entries, the config-index entry and the env keys, and keeps the
 * files and the tables (deleting consent proofs and the audit chain is a decision, never a side
 * effect).
 *
 * @module
 */
import type { DevkitInstallContext, DevkitInstaller } from '@strutvane/framework/devkit'
import {
  CONFIG_PATH,
  CONFIG_SOURCE,
  MIGRATION_PATH,
  migrationSource,
  POLICY_PATH,
  POLICY_SOURCE,
  SOURCES_PATH,
  SOURCES_SOURCE,
} from './install/stubs.ts'

const ENV_KEYS = ['PRIVACY_ENABLED', 'PRIVACY_EXPORT_DISK', 'PRIVACY_COOLING_OFF_HOURS'] as const
const PROVIDER = { specifier: '@strutvane/privacy/provider', name: 'PrivacyServiceProvider' }
const SOURCES_PROVIDER = {
  specifier: '../app/providers/privacy-sources.provider.ts',
  name: 'PrivacySourcesProvider',
}
const CONFIG = { specifier: './privacy.ts', name: 'privacy' }

/**
 * The installer (see the module docs).
 *
 * @example
 * await runInstaller(installer, { projectRoot: '/srv/shop', answers: { tenancy: true } })
 */
export const installer: DevkitInstaller = {
  name: '@strutvane/privacy',
  description: 'Privacy: config, admin policy, sources provider, privacy migration and provider',
  async install(ctx: DevkitInstallContext): Promise<void> {
    await writeOnce(ctx, CONFIG_PATH, CONFIG_SOURCE)
    await writeOnce(ctx, POLICY_PATH, POLICY_SOURCE)
    await writeOnce(ctx, SOURCES_PATH, SOURCES_SOURCE)
    if (!(await ctx.fs.exists(MIGRATION_PATH))) {
      const { tenancy, column } = await tenancyOf(ctx)
      await ctx.fs.write(MIGRATION_PATH, migrationSource(tenancy, column))
      if (tenancy)
        ctx.log.info(
          'Tenancy is on: the privacy tables get a tenant column (and row-level security on PostgreSQL).',
        )
    }
    await ctx.env.add('Privacy (@strutvane/privacy)', [
      {
        key: 'PRIVACY_ENABLED',
        value: 'true',
        comment: 'Serve the privacy API (export, erasure, consent) and run its jobs',
      },
      {
        key: 'PRIVACY_EXPORT_DISK',
        value: 'local',
        comment: 'The private disk exports are written to (never a public disk)',
      },
      {
        key: 'PRIVACY_COOLING_OFF_HOURS',
        value: '72',
        comment: 'Hours between a confirmed erasure and the erasure itself',
      },
    ])
    await ctx.app.addProvider(PROVIDER)
    await ctx.app.addProvider(SOURCES_PROVIDER)
    await ctx.app.addConfig(CONFIG)
    ctx.log.info('Run `node strut migrate` to create the privacy tables.')
    ctx.log.info(
      'Declare every table that holds personal data in app/providers/privacy-sources.provider.ts, then check `node strut privacy:sources`.',
    )
    ctx.log.info(
      'Decide who administers requests in app/policies/privacy-request.policy.ts, and declare consent purposes in config/privacy.ts.',
    )
    ctx.log.info(
      'This package is not legal advice: retention periods, lawful bases and what you keep are your decisions.',
    )
  },
  async uninstall(ctx: DevkitInstallContext): Promise<void> {
    await ctx.app.removeProvider(SOURCES_PROVIDER)
    await ctx.app.removeProvider(PROVIDER)
    await ctx.app.removeConfig(CONFIG)
    await ctx.env.remove(ENV_KEYS)
    ctx.log.info(
      `Kept ${CONFIG_PATH}, ${POLICY_PATH}, ${SOURCES_PATH}, the migration and the privacy tables (consent proofs and the audit chain). Remove them yourself if you no longer need them.`,
    )
  },
}

export default installer

async function writeOnce(ctx: DevkitInstallContext, path: string, source: string): Promise<void> {
  if (await ctx.fs.exists(path)) ctx.log.info(`${path} exists; kept as it is.`)
  else await ctx.fs.write(path, source)
}

/**
 * Does the app use tenancy, and with which column? An explicit answer (`--tenancy` /
 * `--no-tenancy`) wins; otherwise `config/tenancy.ts` (plain data in the skeleton) saying
 * `enabled: true`, and its `column` (default `tenant_id`).
 */
async function tenancyOf(
  ctx: DevkitInstallContext,
): Promise<{ readonly tenancy: boolean; readonly column: string }> {
  const exists = await ctx.fs.exists('config/tenancy.ts')
  // Comments first: the skeleton's own comment mentions enabled: true in prose.
  const code = exists
    ? (await ctx.fs.read('config/tenancy.ts'))
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:'"])\/\/.*$/gm, '$1')
    : ''
  const column = /\bcolumn\s*:\s*['"]([a-z][a-z0-9_]{0,62})['"]/.exec(code)?.[1] ?? 'tenant_id'
  const answer = ctx.answers['tenancy']
  const tenancy = typeof answer === 'boolean' ? answer : /\benabled\s*:\s*true\b/.test(code)
  return { tenancy, column }
}
