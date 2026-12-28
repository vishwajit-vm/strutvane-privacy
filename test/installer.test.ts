/**
 * The installer through the framework's real installer kit (staged, transactional writes), on a
 * skeleton-shaped app: what it writes, tenancy detection, idempotence, a clean uninstall, and
 * that the written files work (the migration replays, the config resolves, the policy denies,
 * the sources provider registers a valid source).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { replayInSandbox } from '@strutvane/framework/database'
import { checkIdempotent, runInstaller } from '@strutvane/framework/devkit'
import { describe, expect, it } from 'vitest'
import {
  CONFIG_PATH,
  CONFIG_SOURCE,
  MIGRATION_FILE_NAME,
  MIGRATION_PATH,
  migrationSource,
  POLICY_PATH,
  POLICY_SOURCE,
  SOURCES_PATH,
  SOURCES_SOURCE,
} from '../src/install/stubs.ts'
import installerDefault, { installer } from '../src/installer.ts'
import { PrivacyRegistry } from '../src/source.ts'
import { tempDir } from './helpers/app.ts'

const PROVIDERS = `// The service providers that run at boot.
import type { AnyProvider } from '@strutvane/framework'
import { AppServiceProvider } from '../app/providers/app.provider.ts'

const providers: readonly AnyProvider[] = [AppServiceProvider]

export default providers
`

const CONFIG_INDEX = `import type { ConfigFiles } from '@strutvane/framework'
import app from './app.ts'

export default { app } satisfies ConfigFiles
`

/** The skeleton's own config/tenancy.ts (its comment mentions `enabled: true`). */
const TENANCY = (
  enabled: boolean,
  column = 'tenant_id',
): string => `// Teams are off. The installer writes \`enabled: true\` when you answer yes to teams.
/* enabled: true in a block comment too */
export default {
  enabled: ${enabled},
  column: '${column}',
}
`

const TABLES = ['privacy_requests', 'privacy_consents', 'privacy_audit']

function skeleton(tenancy?: boolean, column?: string): string {
  const root = tempDir('privacy-install-')
  for (const dir of [
    'bootstrap',
    'config',
    join('database', 'migrations'),
    join('app', 'policies'),
    join('app', 'providers'),
  ])
    mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, 'bootstrap', 'providers.ts'), PROVIDERS)
  writeFileSync(join(root, 'config', 'index.ts'), CONFIG_INDEX)
  if (tenancy !== undefined)
    writeFileSync(join(root, 'config', 'tenancy.ts'), TENANCY(tenancy, column))
  writeFileSync(join(root, '.env'), 'APP_NAME=Shop\n')
  writeFileSync(join(root, '.env.example'), 'APP_NAME=\n')
  writeFileSync(join(root, 'package.json'), '{ "name": "shop", "private": true }\n')
  return root
}

const read = (root: string, path: string): string => readFileSync(join(root, path), 'utf8')

describe('installer', () => {
  it('writes config, policy, sources provider, migration, env keys, and lists providers and config', async () => {
    const root = skeleton()
    const result = await runInstaller(installer, { projectRoot: root })
    expect(result.committed).toBe(true)
    expect(read(root, CONFIG_PATH)).toBe(CONFIG_SOURCE)
    expect(read(root, POLICY_PATH)).toBe(POLICY_SOURCE)
    expect(read(root, SOURCES_PATH)).toBe(SOURCES_SOURCE)
    for (const table of TABLES) expect(read(root, MIGRATION_PATH)).toContain(`'${table}'`)
    expect(read(root, MIGRATION_PATH)).not.toContain('t.tenant(')
    expect(read(root, '.env')).toMatch(/^PRIVACY_ENABLED=true$/m)
    expect(read(root, '.env.example')).toMatch(/^PRIVACY_COOLING_OFF_HOURS=72$/m)
    expect(read(root, '.env.example')).toMatch(/^PRIVACY_EXPORT_DISK=local$/m)
    const providers = read(root, 'bootstrap/providers.ts')
    expect(providers).toContain(
      "import { PrivacyServiceProvider } from '@strutvane/privacy/provider'",
    )
    expect(providers).toContain(
      "import { PrivacySourcesProvider } from '../app/providers/privacy-sources.provider.ts'",
    )
    expect(providers).toMatch(
      /\[AppServiceProvider, PrivacyServiceProvider, PrivacySourcesProvider\]/,
    )
    expect(read(root, 'config/index.ts')).toContain("import privacy from './privacy.ts'")
    expect(installerDefault).toBe(installer)
  })

  it('detects tenancy from config/tenancy.ts, ignoring comments; an answer wins', async () => {
    const on = skeleton(true)
    await runInstaller(installer, { projectRoot: on })
    expect(read(on, MIGRATION_PATH)).toContain("t.tenant('tenant_id')")
    expect(read(on, MIGRATION_PATH)).toContain("t.unique(['tenant_id', 'seq'])")
    const off = skeleton(false)
    await runInstaller(installer, { projectRoot: off })
    expect(read(off, MIGRATION_PATH)).not.toContain('t.tenant(')
    const forced = skeleton(false)
    await runInstaller(installer, { projectRoot: forced, answers: { tenancy: true } })
    expect(read(forced, MIGRATION_PATH)).toContain("t.tenant('tenant_id')")
    const refused = skeleton(true)
    await runInstaller(installer, { projectRoot: refused, answers: { tenancy: false } })
    expect(read(refused, MIGRATION_PATH)).not.toContain('t.tenant(')
  })

  it("uses the app's tenant column", async () => {
    const root = skeleton(true, 'team_id')
    await runInstaller(installer, { projectRoot: root })
    const replay = await replayInSandbox(join(root, 'database', 'migrations'))
    for (const name of TABLES) {
      const table = replay.state.tables.find((t) => t.name === name)
      expect(table?.columns.find((c) => c.tenant === true)?.name).toBe('team_id')
    }
    expect(() => migrationSource(true, "x'); drop")).toThrow(/lowercase column name/)
  })

  it("is idempotent and keeps the app's own files", async () => {
    const root = skeleton()
    writeFileSync(join(root, CONFIG_PATH), '// mine\nexport default {}\n')
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, CONFIG_PATH)).toBe('// mine\nexport default {}\n')
    expect(await checkIdempotent(installer, { projectRoot: root })).toEqual([])
  })

  it('uninstalls providers, config entry and env keys, and keeps files and data', async () => {
    const root = skeleton()
    await runInstaller(installer, { projectRoot: root })
    await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(read(root, 'bootstrap/providers.ts')).toBe(PROVIDERS)
    expect(read(root, 'config/index.ts')).toBe(CONFIG_INDEX)
    expect(read(root, '.env')).not.toContain('PRIVACY_')
    expect(read(root, MIGRATION_PATH)).toContain("'privacy_audit'")
    expect(read(root, SOURCES_PATH)).toBe(SOURCES_SOURCE)
  })

  it.each([false, true])(
    'the written migration replays in the framework sandbox (tenancy %s)',
    async (tenancy) => {
      const root = skeleton(tenancy)
      await runInstaller(installer, { projectRoot: root })
      const replay = await replayInSandbox(join(root, 'database', 'migrations'))
      for (const name of TABLES) {
        const table = replay.state.tables.find((t) => t.name === name)
        expect(table?.internal).toBe(true)
        expect(table?.columns.some((c) => c.tenant === true)).toBe(tenancy)
      }
      expect(replay.migrations.map((m) => m.name)).toEqual([
        MIGRATION_FILE_NAME.replace(/\.ts$/, ''),
      ])
    },
  )

  it('writes a config that resolves, a policy that denies, and a sources provider that registers', async () => {
    const { resolveSettings } = await import('../src/settings.ts')
    // Inside the package (not the OS temp folder), so the files' framework imports resolve.
    const dir = mkdtempSync(join(import.meta.dirname, '.generated-'))
    try {
      writeFileSync(join(dir, 'privacy.ts'), CONFIG_SOURCE)
      writeFileSync(join(dir, 'privacy-request.policy.ts'), POLICY_SOURCE)
      // The provider imports the published package; point it at the source here.
      const index = pathToFileURL(join(import.meta.dirname, '..', 'src', 'index.ts')).href
      writeFileSync(
        join(dir, 'sources.ts'),
        SOURCES_SOURCE.replace("'@strutvane/privacy'", `'${index}'`),
      )
      const config = (await import(pathToFileURL(join(dir, 'privacy.ts')).href)) as {
        default: { build(env: unknown): unknown }
      }
      const env = {
        boolean: (_key: string, fallback: boolean) => fallback,
        integer: (_key: string, fallback: number) => fallback,
        string: (_key: string, fallback: string) => fallback,
      }
      const settings = resolveSettings(config.default.build(env))
      expect(settings.erasure.coolingOffHours).toBe(72)
      const policy = (await import(pathToFileURL(join(dir, 'privacy-request.policy.ts')).href)) as {
        default: new () => Record<string, (user: unknown, context?: unknown) => boolean>
      }
      const instance = new policy.default()
      const admin = { id: '1', roles: ['privacy-officer', 'admin'] }
      for (const method of ['viewAny', 'create', 'cancel'])
        expect(instance[method]?.(admin, { kind: 'export', userId: '2', request: {} })).toBe(false)
      const sources = (await import(pathToFileURL(join(dir, 'sources.ts')).href)) as {
        PrivacySourcesProvider: new (app: unknown) => { boot(app: unknown): void }
      }
      const { PrivacyRegistryToken } = await import('../src/source.ts')
      const registry = new PrivacyRegistry()
      const app = {
        make: (token: unknown) => (token === PrivacyRegistryToken ? registry : undefined),
      }
      new sources.PrivacySourcesProvider(app).boot(app)
      expect(
        registry.list().map((source) => [source.name, source.scope, source.erase.strategy]),
      ).toEqual([['account', 'global', 'delete']])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
