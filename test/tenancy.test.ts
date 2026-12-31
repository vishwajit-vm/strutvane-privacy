/**
 * Tenancy at install time (acceptance A-15 and A-16): the reader understands every shape of
 * `config/tenancy.ts` the installer and the skeleton write, and the installer refuses, without
 * changing anything, when the setting is unclear or an existing migration disagrees with it.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInstaller } from '@strutvane/framework/devkit'
import { describe, expect, it } from 'vitest'
import { CONFIG_PATH, MIGRATION_PATH, migrationSource } from '../src/install/stubs.ts'
import { hasTenantColumn, readTenancyConfig, stripComments } from '../src/install/tenancy.ts'
import { installer } from '../src/installer.ts'
import { tempDir } from './helpers/app.ts'

const COMMAND = 'install:privacy'

/** What create-strutvane 0.5.7 writes for `--teams` (JSON-style quoted keys, prose comments). */
const GENERATED = (
  enabled: boolean,
): string => `// Teams: each customer company sees only its own data. Turn them on later with node strut install:teams.
// \`node strut migrate\` and \`db:seed\` read this file directly, so keep it plain data.
// "resolver": how a request picks its team (the in-app team switcher, or the subdomain).
export default {
  "enabled": ${enabled},
  "column": "tenant_id",
  "resolver": "session"
}
`

function app(tenancy?: string): string {
  const root = tempDir('privacy-tenancy-')
  for (const dir of ['bootstrap', 'config', join('database', 'migrations')])
    mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, 'bootstrap', 'providers.ts'), 'export default []\n')
  writeFileSync(join(root, 'config', 'index.ts'), 'export default {}\n')
  writeFileSync(join(root, '.env'), 'APP_NAME=Shop\n')
  writeFileSync(join(root, '.env.example'), 'APP_NAME=\n')
  writeFileSync(join(root, 'package.json'), '{ "name": "shop", "private": true }\n')
  if (tenancy !== undefined) writeFileSync(join(root, 'config', 'tenancy.ts'), tenancy)
  return root
}

const read = (root: string, path: string): string => readFileSync(join(root, path), 'utf8')

describe('readTenancyConfig', () => {
  it.each([
    ['generated JSON, on', GENERATED(true), true],
    ['generated JSON, off', GENERATED(false), false],
    ['plain keys', 'export default { enabled: true }', true],
    ['single quotes', "export default { 'enabled': true }", true],
    ['spacing and new lines', 'export default {\n  enabled\n    :\n  true ,\n}', true],
    [
      'false in code, true in comments',
      '// enabled: true\n/* "enabled": true */ export default { enabled: false }',
      false,
    ],
    ['true in a string is not a setting', "export default { note: 'enabled: true' }", undefined],
    ['a computed value', "export default { enabled: env.boolean('TEAMS', false) }", undefined],
    ['a longer key', 'export default { enabledFor: true }', undefined],
  ])('%s', (_name, source, enabled) => {
    expect(readTenancyConfig(source).enabled).toBe(enabled)
  })

  it('reads the column, quoted or not, and falls back to tenant_id for anything unsafe', () => {
    expect(readTenancyConfig('{ "column": "team_id" }').column).toBe('team_id')
    expect(readTenancyConfig("{ column: 'org_id' }").column).toBe('org_id')
    expect(readTenancyConfig('{ enabled: true }').column).toBe('tenant_id')
    expect(readTenancyConfig("{ column: 'Team-Id' }").column).toBe('tenant_id')
    expect(readTenancyConfig("// column: 'x_id'\n{ }").column).toBe('tenant_id')
  })

  it('strips comments but never inside strings, and survives unterminated ones', () => {
    expect(stripComments('a // x\nb /* y */ c \'d // e\' "f /* g */" `h // i`')).toBe(
      'a \nb   c \'d // e\' "f /* g */" `h // i`',
    )
    expect(stripComments("'it\\'s' // gone")).toBe("'it\\'s' ")
    expect(stripComments('a /* never closed')).toBe('a  ')
    expect(stripComments('a // last line')).toBe('a ')
  })

  it('sees the tenant column in a migration, not in its comments', () => {
    expect(hasTenantColumn(migrationSource(true))).toBe(true)
    expect(hasTenantColumn(migrationSource(false))).toBe(false)
    expect(hasTenantColumn("// t.tenant('tenant_id')\nexport default {}")).toBe(false)
  })
})

describe('installer tenancy', () => {
  it('writes the tenant column in an app made with --teams (A-16)', async () => {
    const root = app(GENERATED(true))
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, MIGRATION_PATH)).toContain("t.tenant('tenant_id')")
  })

  it('keeps a migration that matches, and says so', async () => {
    const root = app(GENERATED(true))
    await runInstaller(installer, { projectRoot: root })
    const before = read(root, MIGRATION_PATH)
    const again = await runInstaller(installer, { projectRoot: root })
    expect(read(root, MIGRATION_PATH)).toBe(before)
    expect(again.messages.map((m) => m.message).join('\n')).toContain('matches the tenancy setting')
  })

  it('refuses a migration without a tenant column when tenancy is on, changing nothing (A-15)', async () => {
    const root = app(GENERATED(true))
    writeFileSync(join(root, MIGRATION_PATH), migrationSource(false))
    for (const answers of [{}, { tenancy: true }]) {
      const error = await runInstaller(installer, { projectRoot: root, answers }).catch(
        (e: unknown) => e,
      )
      expect(error).toMatchObject({ code: 'installer_failed' })
      const message = String((error as Error).message)
      expect(message).toContain('without a tenant column, but tenancy is on')
      expect(message).toContain(`delete ${MIGRATION_PATH} and run node strut ${COMMAND} again`)
      expect(message).toContain('node strut migrate:rollback')
    }
    expect(read(root, MIGRATION_PATH)).toBe(migrationSource(false))
    expect(existsSync(join(root, CONFIG_PATH))).toBe(false)
  })

  it('refuses a tenant migration when tenancy is off', async () => {
    const root = app(GENERATED(false))
    writeFileSync(join(root, MIGRATION_PATH), migrationSource(true))
    await expect(runInstaller(installer, { projectRoot: root })).rejects.toThrow(
      'with a tenant column, but tenancy is off (config/tenancy.ts)',
    )
  })

  it('refuses an unclear setting unless --tenancy or --no-tenancy says it', async () => {
    const root = app("export default { enabled: env.boolean('TEAMS', false) }")
    await expect(runInstaller(installer, { projectRoot: root })).rejects.toThrow(
      `node strut ${COMMAND} --tenancy`,
    )
    expect(existsSync(join(root, MIGRATION_PATH))).toBe(false)
    await runInstaller(installer, { projectRoot: root, answers: { tenancy: false } })
    expect(read(root, MIGRATION_PATH)).not.toContain('t.tenant(')
  })

  it('treats a missing config/tenancy.ts as no tenancy', async () => {
    const root = app()
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, MIGRATION_PATH)).not.toContain('t.tenant(')
  })
})
