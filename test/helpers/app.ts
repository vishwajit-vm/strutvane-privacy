/**
 * Shared test setup: a real booted v2 `Application` with the privacy provider, a real database
 * (SQLite through `node:sqlite`, or PGlite: real PostgreSQL in WebAssembly), the app's
 * migrations, the installer's own privacy migration and the framework's notifications table
 * replayed through the framework's real migration sandbox and run with its real migrator (so the
 * tenant variant gets the ADR-0007 row-level-security policies on PostgreSQL), the real `sync`
 * queue, the real local disk, the real encrypter and URL signer, and a faked mailer.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import {
  Application,
  type AuthUser,
  DatabaseConnectionToken,
  defineConfig,
  type MailFake,
  MailManagerToken,
  notificationsTableMigration,
  type Policy,
  PolicyRegistryToken,
  ServiceProvider,
} from '@strutvane/framework'
import {
  type Actor,
  HTTP_HOOKS,
  type HttpRequestHookPayload,
  type LogFields,
  type Logger,
  type LogLevel,
} from '@strutvane/framework/contracts'
import { type Clock, ClockToken, HooksToken, LoggerToken } from '@strutvane/framework/core'
import {
  Connection,
  Model,
  pgliteDriver,
  registerSchema,
  replayInSandbox,
  runMigrations,
  runWithoutTenant,
  runWithTenant,
  sql,
  sqliteDriver,
  unsafeRaw,
} from '@strutvane/framework/database'
import { afterEach } from 'vitest'
import { ErasureCodeMail } from '../../src/confirm.ts'
import { MIGRATION_FILE_NAME, migrationSource } from '../../src/install/stubs.ts'
import { PrivacyServiceProvider } from '../../src/provider.ts'
import type { PrivacyService } from '../../src/service.ts'
import { PrivacyRegistryToken, type PrivacySourceDefinition } from '../../src/source.ts'
import { tableSource } from '../../src/table-source.ts'
import { PrivacyToken } from '../../src/tokens.ts'

/** A generated 32-byte key (never a fixed test value). */
export const APP_KEY: string = `base64:${randomBytes(32).toString('base64')}`

/** Tenant ids (the framework requires UUIDs). */
export const TENANT_A = '01937e2a-0000-7000-8000-00000000000a'
export const TENANT_B = '01937e2a-0000-7000-8000-00000000000b'

/** A logger that keeps every entry. */
export class MemoryLogger implements Logger {
  readonly entries: { level: LogLevel; message: string; fields: LogFields | undefined }[] = []
  trace(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'trace', message, fields })
  }
  debug(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'debug', message, fields })
  }
  info(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'info', message, fields })
  }
  warn(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'warn', message, fields })
  }
  error(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'error', message, fields })
  }
  fatal(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'fatal', message, fields })
  }
  child(): Logger {
    return this
  }
  isLevelEnabled(): boolean {
    return true
  }
  async flush(): Promise<void> {}
  /** Messages at one level. */
  messages(level: LogLevel): string[] {
    return this.entries.filter((e) => e.level === level).map((e) => e.message)
  }
}

/** A clock that only moves when told to. */
export class StepClock implements Clock {
  #now: number
  constructor(start: number = Date.UTC(2026, 11, 13, 10, 0, 0)) {
    this.#now = start
  }
  now(): number {
    return this.#now
  }
  advance(ms: number): void {
    this.#now += ms
  }
}

/** One hour in milliseconds. */
export const HOUR = 3_600_000

const temps: string[] = []
const cleanups: (() => Promise<void>)[] = []

/** A fresh temp folder, removed after the test. */
export function tempDir(prefix = 'privacy-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined)
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** An actor for `call()`; `tenantId` becomes the request's tenant (the test hook below). */
export function actor(id: string, roles: readonly string[] = ['member'], tenantId?: string): Actor {
  return {
    id,
    type: 'user',
    roles: [...roles],
    attrs: {},
    ...(tenantId === undefined ? {} : { tenantId }),
  } as Actor
}

const rolesOf = (user: AuthUser | null): readonly string[] =>
  user === null ? [] : ((user as Actor).roles ?? [])

/** The admin policy: `privacy-admin` may do everything, but never for user `999` (not in the team). */
export const privacyRequestPolicy: {
  viewAny(user: AuthUser | null): boolean
  create(user: AuthUser | null, context: { readonly userId: string }): boolean
  cancel(user: AuthUser | null): boolean
} = {
  viewAny: (user) => rolesOf(user).includes('privacy-admin'),
  create: (user, context) => rolesOf(user).includes('privacy-admin') && context.userId !== '999',
  cancel: (user) => rolesOf(user).includes('privacy-admin'),
}

const APP_TABLES = (
  tenancy: boolean,
): string => `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('users', (t) => {
      t.id()
      t.string('name')
      t.string('email').nullable()
      t.string('password').nullable().hidden()
    }, { global: true })
    schema.create('notes', (t) => {
      t.id()
${tenancy ? '      t.tenant()\n' : ''}      t.string('user_id')
      t.string('text')
      t.bigInteger('written_ms')
      t.timestamp('written_at').nullable()
    })
  },
  down(schema) {
    schema.dropIfExists('notes')
    schema.dropIfExists('users')
  },
})
`

/**
 * How long one migration replay may take in these tests. The framework's default is 10 s
 * (`DEFAULT_SANDBOX_TIMEOUT_MS`), which a fully loaded machine (several repos' gates running at
 * once) sometimes exceeds just starting the sandboxed Node process, failing the suite with
 * `SandboxError: Replaying the migrations took longer than 10000 ms`. Allow more, but stay under
 * the 30 s test timeout (vitest.config.ts) so a real hang still reports the replay error.
 */
const REPLAY_TIMEOUT_MS = 25_000

type Replay = Awaited<ReturnType<typeof replayInSandbox>>
const replays = new Map<boolean, Promise<Replay>>()

/** The replayed migrations for a variant (the sandbox runs once per variant per file). */
function replayFor(tenancy: boolean): Promise<Replay> {
  let found = replays.get(tenancy)
  if (found === undefined) {
    found = (async () => {
      const dir = mkdtempSync(join(tmpdir(), 'privacy-migrations-'))
      writeFileSync(join(dir, '2026_01_01_000000_create_app_tables.ts'), APP_TABLES(tenancy))
      writeFileSync(join(dir, MIGRATION_FILE_NAME), migrationSource(tenancy))
      writeFileSync(
        join(dir, '2026_12_14_000000_create_notifications_table.ts'),
        notificationsTableMigration({
          table: 'notifications',
          tenantColumn: tenancy ? 'tenant_id' : undefined,
        }),
      )
      try {
        return await replayInSandbox(dir, { timeoutMs: REPLAY_TIMEOUT_MS })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })()
    replays.set(tenancy, found)
  }
  return found
}

/** The app's own sources in these tests: the account (global) and notes (tenant). */
export function appSources(): PrivacySourceDefinition[] {
  return [
    tableSource({
      name: 'account',
      description: 'Your account.',
      table: 'users',
      scope: 'global',
      order: 1000,
      match: (user) => ({ id: user.id }),
      erase: { strategy: 'delete' },
    }),
    tableSource({
      name: 'notes',
      table: 'notes',
      match: (user) => ({ user_id: user.id }),
      columns: ['id', 'text', 'written_ms'],
      erase: { strategy: 'delete' },
      retention: { column: 'written_ms', days: 30, unit: 'ms' },
    }),
  ]
}

/** Database engines the suites run on. */
export type EngineName = 'sqlite' | 'pglite'

/** Options for {@link privacyApp}. */
export interface PrivacyAppOptions {
  readonly engine?: EngineName
  readonly tenancy?: boolean
  /** `config/privacy.ts`; default: one purpose, no cooling-off change. `null` for no config. */
  readonly settings?: Readonly<Record<string, unknown>> | null
  /** Sources registered by the app (default {@link appSources}). */
  readonly sources?: readonly PrivacySourceDefinition[]
  /** Run as a non-owner role after migrating (PostgreSQL: row-level security applies). */
  readonly runtimeRole?: boolean
  /** Extra bindings before boot. */
  readonly before?: (app: Application) => void
  /** `config/filesystems.ts`. */
  readonly filesystems?: Readonly<Record<string, unknown>>
  /** Fake the mailer (default `true`). */
  readonly fakeMail?: boolean
  /** Migrate as if tenancy were this (default: `tenancy`): a mismatch is a misconfigured app. */
  readonly migrationTenancy?: boolean
  /** More config files, by key (`queue`, `mail`…). */
  readonly config?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
}

/** What {@link privacyApp} returns. */
export interface PrivacyApp {
  readonly app: Application
  readonly logger: MemoryLogger
  readonly clock: StepClock
  readonly connection: Connection
  readonly basePath: string
  readonly mail: MailFake | undefined
  /** The privacy service. */
  service(): PrivacyService
  /** Call the app's API as `actor` (anonymous by default). */
  call(
    method: string,
    path: string,
    init?: {
      readonly actor?: Actor | null
      readonly body?: unknown
      readonly raw?: string
      readonly headers?: Readonly<Record<string, string>>
      readonly csrf?: boolean
    },
  ): Promise<Response>
  /** Call and parse JSON. */
  json(
    method: string,
    path: string,
    init?: Parameters<PrivacyApp['call']>[2],
  ): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }>
  /** Every row of a table, oldest first, read as the owner (no tenant scope). */
  rows(table: string, tenant?: string): Promise<Record<string, unknown>[]>
  /** Create a row through the ORM, in `tenant` when given. */
  create(
    table: string,
    values: Readonly<Record<string, unknown>>,
    tenant?: string,
  ): Promise<Record<string, unknown>>
  /** The confirmation codes mailed so far, oldest first. */
  codes(): string[]
  /** Run `work` inside the app (and `tenant`, when given). */
  inApp<T>(work: () => Promise<T>, tenant?: string): Promise<T>
}

const DEFAULT_SETTINGS = {
  consent: { purposes: { newsletter: { version: '2', description: 'Product news by email' } } },
}

type UntypedModel = (table: string) => {
  forceCreate(input: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>>
}

/** A real Application with the privacy provider, booted (APP_ENV=testing). */
export async function privacyApp(options: PrivacyAppOptions = {}): Promise<PrivacyApp> {
  const tenancy = options.tenancy ?? false
  const engine = options.engine ?? 'sqlite'
  const basePath = tempDir('privacy-app-')
  for (const dir of [
    ['storage', 'framework'],
    ['storage', 'logs'],
    ['storage', 'app', 'private'],
  ])
    mkdirSync(join(basePath, ...dir), { recursive: true })
  const replay = await replayFor(options.migrationTenancy ?? tenancy)
  const connection =
    engine === 'sqlite'
      ? new Connection(sqliteDriver(':memory:'))
      : new Connection(pgliteDriver(await PGlite.create()))
  cleanups.push(() => connection.close())
  await runMigrations(connection, replay)
  if (options.runtimeRole === true && engine === 'pglite') {
    await runWithoutTenant('test setup', async () => {
      await connection.run(sql`CREATE ROLE app_runtime NOLOGIN`)
      await connection.run(sql`GRANT USAGE ON SCHEMA public TO app_runtime`)
      await connection.run(
        sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_runtime`,
      )
      await connection.run(
        sql`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_runtime`,
      )
      await connection.run(sql`SET ROLE app_runtime`)
    })
  }
  registerSchema({
    version: 1,
    tables: Object.fromEntries(replay.state.tables.map((table) => [table.name, table])),
  })
  const sources = options.sources ?? appSources()
  class TestProvider extends ServiceProvider {
    override boot(app: Application): void {
      // The auth package's job in a real app: the actor's tenant becomes the request's tenant.
      app.make(HooksToken).on(
        HTTP_HOOKS.request,
        (payload) => {
          const p = payload as HttpRequestHookPayload
          const tenantId = (p.actor as { tenantId?: string } | null)?.tenantId
          if (tenantId === undefined) return undefined
          return { ...p, tenant: { id: tenantId } } as HttpRequestHookPayload
        },
        { name: 'test.tenant' },
      )
      app
        .make(PolicyRegistryToken)
        .register({ name: 'PrivacyRequest' }, privacyRequestPolicy as unknown as Policy<unknown>)
      if (sources.length > 0) app.make(PrivacyRegistryToken).register(...sources)
    }
  }
  // Exports are confirmed by a code by default; most suites test the export itself, so they
  // switch that off unless they set it (exports-confirmation tests do).
  const given: Readonly<Record<string, unknown>> | null =
    options.settings === undefined ? DEFAULT_SETTINGS : options.settings
  const exportsGiven = (given?.['exports'] ?? {}) as Readonly<Record<string, unknown>>
  const settings =
    given === null ? null : { ...given, exports: { confirmation: 'none', ...exportsGiven } }
  const app = Application.configure({
    basePath,
    env: { APP_ENV: 'testing', APP_KEY, APP_URL: 'http://localhost' },
  })
    .withConfig({
      app: defineConfig(() => ({
        name: 'privacy',
        env: 'testing',
        debug: false,
        url: 'http://localhost',
        key: APP_KEY,
      })),
      tenancy: defineConfig(() => ({ enabled: tenancy, column: 'tenant_id' })),
      ...(options.filesystems === undefined
        ? {}
        : { filesystems: defineConfig(() => options.filesystems) }),
      ...(settings === null ? {} : { privacy: defineConfig(() => settings) }),
      ...Object.fromEntries(
        Object.entries(options.config ?? {}).map(([key, value]) => [
          key,
          defineConfig(() => value),
        ]),
      ),
    })
    .withProviders([PrivacyServiceProvider, TestProvider])
    .create()
  const logger = new MemoryLogger()
  const clock = new StepClock()
  app.container.value(LoggerToken, logger)
  app.container.value(ClockToken, clock)
  app.container.value(DatabaseConnectionToken, connection)
  options.before?.(app)
  await app.boot()
  cleanups.push(async () => {
    await app.shutdown()
  })
  const mail = options.fakeMail === false ? undefined : app.make(MailManagerToken).fake()
  const call: PrivacyApp['call'] = (method, path, init = {}) => {
    const { actor: who = null, body, raw, headers = {}, csrf = false } = init
    const text = raw ?? (body === undefined ? undefined : JSON.stringify(body))
    return app.handle(
      new Request(path.startsWith('http') ? path : `http://localhost${path}`, {
        method,
        ...(text === undefined
          ? { headers }
          : { body: text, headers: { 'content-type': 'application/json', ...headers } }),
      }),
      { testing: { withoutCsrf: !csrf, ...(who === null ? {} : { actor: who }) } },
    )
  }
  const inApp = <T>(work: () => Promise<T>, tenant?: string): Promise<T> =>
    app.run(() => (tenant === undefined ? work() : runWithTenant(tenant, work)))
  return {
    app,
    logger,
    clock,
    connection,
    basePath,
    mail,
    service: () => app.make(PrivacyToken),
    call,
    async json(method, path, init) {
      const response = await call(method, path, init)
      const text = await response.text()
      return {
        status: response.status,
        headers: response.headers,
        body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
      }
    },
    async rows(table, tenant) {
      const result = await runWithoutTenant('test inspection', () =>
        connection.run(
          unsafeRaw('test inspection', sql`SELECT * FROM ${sql.id(table)} ORDER BY 1`),
          tenant === undefined ? {} : { tenantId: tenant },
        ),
      )
      return result.rows.map((row) => ({ ...row }))
    },
    async create(table, values, tenant) {
      const make = () => (Model as unknown as UntypedModel)(table).forceCreate(values)
      const row = await app.run(() =>
        tenant === undefined ? runWithoutTenant('test seed', make) : runWithTenant(tenant, make),
      )
      return { ...row }
    },
    codes() {
      return (mail?.sent ?? [])
        .map((sent) => sent.mailable)
        .filter((mailable): mailable is ErasureCodeMail => mailable instanceof ErasureCodeMail)
        .map((mailable) => mailable.code)
    },
    inApp,
  }
}

/** Seed two users (Ada = 1, Bo = 2) and a note each, in `tenant` when given. */
export async function seed(fx: PrivacyApp, tenant?: string): Promise<void> {
  await fx.create('users', { name: 'Ada', email: 'ada@example.com', password: 'hash-ada' })
  await fx.create('users', { name: 'Bo', email: 'bo@example.com', password: 'hash-bo' })
  await fx.create(
    'notes',
    { user_id: '1', text: 'Ada private note', written_ms: fx.clock.now() },
    tenant,
  )
  await fx.create(
    'notes',
    { user_id: '2', text: 'Bo private note', written_ms: fx.clock.now() },
    tenant,
  )
}
