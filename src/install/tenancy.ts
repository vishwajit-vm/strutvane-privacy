/**
 * Reading an app's tenancy setting at install time, and checking an existing migration against it
 * (acceptance A-15 and A-16, 2026-12-29).
 *
 * **Why it is not a regex over the file.** The installer of create-strutvane writes
 * `config/tenancy.ts` as JSON (`"enabled": true`), the skeleton writes plain keys
 * (`enabled: true`), and both carry comments that mention `enabled: true` in prose. The 0.1.0
 * check only knew the unquoted shape, so in a teams app it wrote tables without a tenant column,
 * and every request then answered 503. Here comments are removed by a scanner that knows string
 * literals (a `//` inside a string is not a comment), and keys may be quoted or not.
 *
 * The file is never imported: an installer must not run app code, and the config may read `.env`
 * helpers that are not loaded yet. A value that is not a plain `true`/`false` literal reads as
 * "not said", and the installer then refuses (fail closed) and asks for `--tenancy` or
 * `--no-tenancy`, instead of guessing "off" and writing tables without a tenant column.
 *
 * The framework has no shared reader yet (strutvane-framework#151 asks for a shared
 * `readTenancyConfig()` in its devkit); this module moves there once it exists.
 *
 * @module
 */

import { DevkitError, type DevkitInstallContext } from '@strutvane/framework/devkit'

/** What `config/tenancy.ts` says. */
export interface TenancyConfig {
  /** `true`/`false` when the file says so with a literal, else `undefined`. */
  readonly enabled: boolean | undefined
  /** The tenant column (default `tenant_id`). */
  readonly column: string
}

/** The column name rule the migration stub enforces. */
const COLUMN = /^[a-z][a-z0-9_]{0,62}$/

/**
 * Remove `//` and `/* *\/` comments outside string and template literals.
 *
 * @example
 * stripComments('a: 1 // enabled: true') // 'a: 1 '
 */
export function stripComments(source: string): string {
  let out = ''
  let quote: string | undefined
  for (let i = 0; i < source.length; i += 1) {
    const char = source.charAt(i)
    const next = source.charAt(i + 1)
    if (quote !== undefined) {
      out += char
      if (char === '\\') {
        out += next
        i += 1
      } else if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char
      out += char
    } else if (char === '/' && next === '/') {
      const end = source.indexOf('\n', i)
      i = end === -1 ? source.length : end - 1
    } else if (char === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      i = end === -1 ? source.length : end + 1
      out += ' '
    } else out += char
  }
  return out
}

/** A key, quoted or not, at the start of an object member. */
function member(name: string, value: string): RegExp {
  return new RegExp(`(?:^|[\\s{,])(["']?)${name}\\1\\s*:\\s*${value}`)
}

/**
 * Read `enabled` and `column` from the source of `config/tenancy.ts`.
 *
 * @example
 * readTenancyConfig('export default { "enabled": true, "column": "team_id" }')
 * // { enabled: true, column: 'team_id' }
 */
export function readTenancyConfig(source: string): TenancyConfig {
  const code = stripComments(source)
  const enabled = member('enabled', '(true|false)\\b').exec(code)?.[2]
  const column = member('column', `(["'])([^"'\\\\]{1,63})\\2`).exec(code)?.[3]
  return {
    enabled: enabled === undefined ? undefined : enabled === 'true',
    column: column !== undefined && COLUMN.test(column) ? column : 'tenant_id',
  }
}

/**
 * Whether a migration's source gives its tables the tenant column (`t.tenant(…)`), comments
 * ignored.
 *
 * @example
 * hasTenantColumn("t.tenant('tenant_id')") // true
 */
export function hasTenantColumn(source: string): boolean {
  return /\bt\.tenant\(/.test(stripComments(source))
}

/** What the installer decided about tenancy and the migration. */
export interface TenancyPlan {
  readonly tenancy: boolean
  readonly column: string
  /** The migration is already there (and agrees with `tenancy`): keep it. */
  readonly keep: boolean
}

/**
 * Decide tenancy for an install and check an existing migration against it. An explicit answer
 * (`--tenancy` / `--no-tenancy`) wins; otherwise `config/tenancy.ts`; no file means no tenancy.
 *
 * Fails closed, before anything is written (the devkit discards the install), when:
 * - `config/tenancy.ts` exists but says neither `enabled: true` nor `enabled: false` plainly;
 * - the migration exists and disagrees (A-15): a re-run with `--tenancy` used to keep the old
 *   tenant-less migration and report "0 file(s) changed". The message says how to fix it,
 *   including when the migration has already run.
 *
 * @example
 * const { tenancy, column, keep } = await planTenancy(ctx, { migrationPath: MIGRATION_PATH, command: 'install:privacy' })
 */
export async function planTenancy(
  ctx: DevkitInstallContext,
  options: { readonly migrationPath: string; readonly command: string },
): Promise<TenancyPlan> {
  const { migrationPath, command } = options
  const answer = ctx.answers['tenancy']
  const exists = await ctx.fs.exists('config/tenancy.ts')
  const config = exists
    ? readTenancyConfig(await ctx.fs.read('config/tenancy.ts'))
    : { enabled: undefined, column: 'tenant_id' }
  const tenancy =
    typeof answer === 'boolean' ? answer : (config.enabled ?? (exists ? undefined : false))
  if (tenancy === undefined)
    throw new DevkitError(
      'installer_failed',
      `config/tenancy.ts does not say enabled: true or enabled: false as a plain value, so it is not clear whether this app has tenancy. Nothing was changed.\n  → Run node strut ${command} --tenancy (an app with teams) or --no-tenancy.`,
    )
  if (!(await ctx.fs.exists(migrationPath))) return { tenancy, column: config.column, keep: false }
  const tenant = hasTenantColumn(await ctx.fs.read(migrationPath))
  if (tenant !== tenancy)
    throw new DevkitError(
      'installer_failed',
      `${migrationPath} was written ${tenant ? 'with' : 'without'} a tenant column, but tenancy is ${tenancy ? 'on' : 'off'}${typeof answer === 'boolean' ? ` (--${tenancy ? '' : 'no-'}tenancy)` : ' (config/tenancy.ts)'}. Nothing was changed.\n  → If node strut migrate has not run it yet: delete ${migrationPath} and run node strut ${command} again. If it has: roll it back first (node strut migrate:rollback until node strut migrate:status shows it as pending), then delete it and install again.`,
    )
  return { tenancy, column: config.column, keep: true }
}
