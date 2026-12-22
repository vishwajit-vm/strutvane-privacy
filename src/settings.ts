/**
 * `config/privacy.ts`: who the users are, how exports and erasures behave, the consent purposes,
 * retention and the limits.
 *
 * The file is plain data (read from `.env` through `defineConfig`), so it can be cached with
 * `node strut config:cache`. Every key is checked here once, at boot: an unknown key or a value of
 * the wrong shape is an error that names the setting, because a typo in a privacy setting
 * (`coolingOff`, `maxbytes`) would otherwise quietly fall back to something the app didn't mean.
 * Sources are code, so they are registered on `PrivacyRegistryToken`, never listed here.
 *
 * @module
 */
import { configError } from './errors.ts'
import type { MessageCatalog } from './messages.ts'

/** The key `config/privacy.ts` is read under. */
export const CONFIG_KEY = 'privacy'

/** Where the API is mounted by default. */
export const DEFAULT_PATH = '/api/privacy'

/** The two confirmation modes for erasure (RFC §5). */
export const CONFIRMATION_MODES = ['code', 'reauth'] as const

/**
 * How an erasure is confirmed: a mailed code (default) or the app's re-authentication check.
 *
 * @example
 * const mode: ConfirmationMode = 'reauth'
 */
export type ConfirmationMode = (typeof CONFIRMATION_MODES)[number]

/**
 * Who the data subjects are (RFC §5: the confirmation mail reads the address from here).
 *
 * @example
 * const users: UserSettings = { type: 'user', table: 'users', emailColumn: 'email' }
 */
export interface UserSettings {
  /** The actor type of a data subject (default `user`): other actor types can't file requests. */
  readonly type: string
  /** The users table (default `users`). */
  readonly table: string
  /** The column holding the user's email address (default `email`). */
  readonly emailColumn: string
}

/**
 * Exports (RFC §4).
 *
 * @example
 * const exports: ExportSettings = { disk: 'local', linkMinutes: 10, keepHours: 72, maxBytes: 26_214_400, sourceTimeoutSeconds: 60, confirmation: 'code' }
 */
export interface ExportSettings {
  /** The private disk exports are written to (default `local`; a public disk stops the boot). */
  readonly disk: string
  /** How long a download link works, in minutes (default 10, at most 60). */
  readonly linkMinutes: number
  /** How long a ready export is kept, in hours (default 72, at most 720). */
  readonly keepHours: number
  /** The largest export, in bytes (default 25 MiB, at most 512 MiB). */
  readonly maxBytes: number
  /** The longest one source may take, in seconds (default 60, at most 600). */
  readonly sourceTimeoutSeconds: number
  /**
   * How an export request is confirmed before anything is built (default `code`, a mailed code;
   * `reauth`, the app's re-authentication check; `none`). An export is the whole of a person's
   * data: a hijacked session must not be enough to take it.
   */
  readonly confirmation: ConfirmationMode | 'none'
}

/**
 * Erasures (RFC §5).
 *
 * @example
 * const erasure: ErasureSettings = { confirmation: 'code', codeMinutes: 30, maxAttempts: 5, coolingOffHours: 72, mailer: undefined }
 */
export interface ErasureSettings {
  /** `code` (default) or `reauth`. */
  readonly confirmation: ConfirmationMode
  /** How long a mailed code works, in minutes (default 30). */
  readonly codeMinutes: number
  /** Wrong codes before the request is cancelled (default 5). */
  readonly maxAttempts: number
  /** Hours between confirmation and erasure (default 72, `0` = at once, at most 720). */
  readonly coolingOffHours: number
  /** The mailer the code is sent with (default: the app's default mailer). */
  readonly mailer: string | undefined
}

/**
 * One consent purpose (RFC §7).
 *
 * @example
 * const newsletter: PurposeSettings = { version: '2026-12', description: 'Product news by email' }
 */
export interface PurposeSettings {
  /** The wording's version: a grant counts only for the current one. */
  readonly version: string
  /** What the user agrees to, as shown to them. */
  readonly description: string
}

/**
 * Retention (RFC §8).
 *
 * @example
 * const retention: RetentionSettings = { requestsDays: 365, sources: { comments: 730 } }
 */
export interface RetentionSettings {
  /** Days a finished request is kept (default 365). */
  readonly requestsDays: number
  /** Per-source overrides of a source's own `retention.days`; `null` turns the rule off. */
  readonly sources: Readonly<Record<string, number | null>>
}

/**
 * The resolved settings.
 *
 * @example
 * const settings = resolveSettings({ consent: { purposes: { newsletter: { version: '1', description: 'News' } } } })
 */
export interface PrivacySettings {
  /** Serve the API and run the jobs at all (default `true`). */
  readonly enabled: boolean
  /** Where the API is mounted (default `/api/privacy`). */
  readonly path: string
  readonly users: UserSettings
  readonly exports: ExportSettings
  readonly erasure: ErasureSettings
  /** The consent purposes, by name (a null-prototype object). */
  readonly purposes: Readonly<Record<string, PurposeSettings>>
  readonly retention: RetentionSettings
  /** Channels for "export ready" / "erasure scheduled" (default `['database']`; `[]` = none). */
  readonly notify: readonly string[]
  /** Per-actor budgets: `requests` per hour (default 5), `consents` per minute (default 30). */
  readonly rateLimits: { readonly requests: number; readonly consents: number }
  /** The policy target of the admin side (default `PrivacyRequest`). */
  readonly adminPolicy: string
  /** Largest request body in bytes (default 4 KiB). */
  readonly maxBodyBytes: number
  /** Message overrides (a partial catalog over the English one). */
  readonly messages: MessageCatalog
}

const MIB = 1_048_576

const TOP_KEYS: ReadonlySet<string> = new Set([
  'enabled',
  'path',
  'users',
  'exports',
  'erasure',
  'consent',
  'retention',
  'notifications',
  'rateLimits',
  'adminPolicy',
  'maxBodyBytes',
  'messages',
])
const USER_KEYS: ReadonlySet<string> = new Set(['type', 'table', 'emailColumn'])
const EXPORT_KEYS: ReadonlySet<string> = new Set([
  'disk',
  'linkMinutes',
  'keepHours',
  'maxBytes',
  'sourceTimeoutSeconds',
  'confirmation',
])
const ERASURE_KEYS: ReadonlySet<string> = new Set([
  'confirmation',
  'codeMinutes',
  'maxAttempts',
  'coolingOffHours',
  'mailer',
])
const CONSENT_KEYS: ReadonlySet<string> = new Set(['purposes'])
const PURPOSE_KEYS: ReadonlySet<string> = new Set(['version', 'description'])
const RETENTION_KEYS: ReadonlySet<string> = new Set(['requestsDays', 'sources'])
const NOTIFICATION_KEYS: ReadonlySet<string> = new Set(['via'])
const LIMIT_KEYS: ReadonlySet<string> = new Set(['requests', 'consents'])

/** A table or column name. */
export const IDENTIFIER: RegExp = /^[a-z][a-z0-9_]{0,62}$/
/** A source or purpose name. */
export const NAME: RegExp = /^[a-z][a-z0-9_.-]{0,63}$/
const PATH = /^(?:\/[a-z0-9][a-z0-9._-]*)+$/
const ACTOR_TYPE = /^[a-z][a-z0-9_-]{0,31}$/
const CHANNEL = /^[a-z][a-z0-9_-]{0,31}$/
const DISK = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const MODEL_NAME = /^[A-Z][A-Za-z0-9]{0,63}$/
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/
const MESSAGE_KEY = /^privacy\.[a-z_.]{1,100}$/

/**
 * Check `config/privacy.ts` and fill in the defaults. `undefined` (no config file) gives the
 * defaults.
 *
 * @throws PrivacyProblem `privacy_invalid_config`, naming the setting, on anything wrong.
 * @example
 * resolveSettings(undefined).erasure.coolingOffHours // 72
 */
export function resolveSettings(raw: unknown): PrivacySettings {
  const input = raw === undefined || raw === null ? {} : record(raw, 'the file')
  known(input, TOP_KEYS, '')
  return Object.freeze({
    enabled: bool(input['enabled'], 'enabled', true),
    path: path(input['path']),
    users: users(input['users']),
    exports: exportSettings(input['exports']),
    erasure: erasure(input['erasure']),
    purposes: purposes(input['consent']),
    retention: retention(input['retention']),
    notify: notify(input['notifications']),
    rateLimits: rateLimits(input['rateLimits']),
    adminPolicy: modelName(input['adminPolicy'], 'adminPolicy', 'PrivacyRequest'),
    maxBodyBytes: integer(input['maxBodyBytes'], 'maxBodyBytes', 4_096, 1_024, 65_536),
    messages: messages(input['messages']),
  })
}

function users(value: unknown): UserSettings {
  const input = section(value, 'users', USER_KEYS)
  const type = input['type'] ?? 'user'
  if (typeof type !== 'string' || !ACTOR_TYPE.test(type))
    fail('users.type must be an actor type, such as user')
  return Object.freeze({
    type,
    table: identifier(input['table'], 'users.table', 'users'),
    emailColumn: identifier(input['emailColumn'], 'users.emailColumn', 'email'),
  })
}

function exportSettings(value: unknown): ExportSettings {
  const input = section(value, 'exports', EXPORT_KEYS)
  const disk = input['disk'] ?? 'local'
  if (typeof disk !== 'string' || !DISK.test(disk))
    fail('exports.disk must name a storage disk, such as local')
  return Object.freeze({
    disk,
    linkMinutes: integer(input['linkMinutes'], 'exports.linkMinutes', 10, 1, 60),
    keepHours: integer(input['keepHours'], 'exports.keepHours', 72, 1, 720),
    maxBytes: integer(input['maxBytes'], 'exports.maxBytes', 25 * MIB, 1_024, 512 * MIB),
    sourceTimeoutSeconds: integer(
      input['sourceTimeoutSeconds'],
      'exports.sourceTimeoutSeconds',
      60,
      1,
      600,
    ),
    confirmation: exportConfirmation(input['confirmation']),
  })
}

function exportConfirmation(value: unknown): ConfirmationMode | 'none' {
  const confirmation = value ?? 'code'
  if (confirmation === 'none') return 'none'
  const mode = CONFIRMATION_MODES.find((candidate) => candidate === confirmation)
  if (mode === undefined)
    fail(`exports.confirmation must be one of ${CONFIRMATION_MODES.join(', ')}, none`)
  return mode
}

function erasure(value: unknown): ErasureSettings {
  const input = section(value, 'erasure', ERASURE_KEYS)
  const confirmation = input['confirmation'] ?? 'code'
  const mode = CONFIRMATION_MODES.find((candidate) => candidate === confirmation)
  if (mode === undefined)
    fail(`erasure.confirmation must be one of ${CONFIRMATION_MODES.join(', ')}`)
  const mailer = input['mailer']
  if (mailer !== undefined && (typeof mailer !== 'string' || !DISK.test(mailer)))
    fail('erasure.mailer must name a mailer from config/mail.ts')
  return Object.freeze({
    confirmation: mode,
    codeMinutes: integer(input['codeMinutes'], 'erasure.codeMinutes', 30, 5, 1_440),
    maxAttempts: integer(input['maxAttempts'], 'erasure.maxAttempts', 5, 1, 10),
    coolingOffHours: integer(input['coolingOffHours'], 'erasure.coolingOffHours', 72, 0, 720),
    mailer,
  })
}

function purposes(value: unknown): Readonly<Record<string, PurposeSettings>> {
  // Null prototype: a purpose name from a URL is looked up here, and `constructor` must not be found.
  const out = Object.create(null) as Record<string, PurposeSettings>
  const input = section(value, 'consent', CONSENT_KEYS)
  const list = input['purposes']
  if (list === undefined) return Object.freeze(out)
  for (const [name, options] of Object.entries(record(list, 'consent.purposes'))) {
    if (!NAME.test(name))
      fail(
        `consent.purposes has "${safe(name)}", which is not a purpose name (lowercase, digits, _ . -)`,
      )
    const where = `consent.purposes.${name}`
    const purpose = section(options, where, PURPOSE_KEYS)
    const version = purpose['version']
    if (typeof version !== 'string' || !VERSION.test(version))
      fail(`${where}.version must be a short version string, such as "2026-12" or "1"`)
    const description = purpose['description']
    if (typeof description !== 'string' || description.length === 0 || description.length > 500)
      fail(`${where}.description must be a text of 1 to 500 characters`)
    out[name] = Object.freeze({ version, description })
  }
  if (Object.keys(out).length > 50) fail('consent.purposes may hold at most 50 purposes')
  return Object.freeze(out)
}

function retention(value: unknown): RetentionSettings {
  const input = section(value, 'retention', RETENTION_KEYS)
  const sources = Object.create(null) as Record<string, number | null>
  const list = input['sources']
  if (list !== undefined)
    for (const [name, days] of Object.entries(record(list, 'retention.sources'))) {
      if (!NAME.test(name))
        fail(`retention.sources has "${safe(name)}", which is not a source name`)
      sources[name] =
        days === null ? null : integer(days, `retention.sources.${name}`, 0, 1, 36_500)
    }
  return Object.freeze({
    requestsDays: integer(input['requestsDays'], 'retention.requestsDays', 365, 1, 36_500),
    sources: Object.freeze(sources),
  })
}

function notify(value: unknown): readonly string[] {
  const input = section(value, 'notifications', NOTIFICATION_KEYS)
  const via = input['via'] ?? ['database']
  if (
    !Array.isArray(via) ||
    via.length > 8 ||
    !via.every((channel) => typeof channel === 'string' && CHANNEL.test(channel))
  )
    fail('notifications.via must be a list of channel names, such as ["database"] (or [] for none)')
  return Object.freeze([...new Set(via as string[])])
}

function rateLimits(value: unknown): PrivacySettings['rateLimits'] {
  const input = section(value, 'rateLimits', LIMIT_KEYS)
  return Object.freeze({
    requests: integer(input['requests'], 'rateLimits.requests', 5, 1, 1_000),
    consents: integer(input['consents'], 'rateLimits.consents', 30, 1, 10_000),
  })
}

function messages(value: unknown): MessageCatalog {
  const out = Object.create(null) as Record<string, string>
  if (value === undefined) return Object.freeze(out)
  for (const [key, text] of Object.entries(record(value, 'messages'))) {
    if (!MESSAGE_KEY.test(key) || typeof text !== 'string' || text.length > 500)
      fail('messages must map privacy.* keys to texts of at most 500 characters')
    out[key] = text
  }
  return Object.freeze(out)
}

function modelName(value: unknown, where: string, fallback: string): string {
  const name = value ?? fallback
  if (typeof name !== 'string' || !MODEL_NAME.test(name))
    fail(`${where} must be a policy target name in PascalCase, for example "PrivacyRequest"`)
  return name
}

function identifier(value: unknown, where: string, fallback: string): string {
  const name = value ?? fallback
  if (typeof name !== 'string' || !IDENTIFIER.test(name))
    fail(`${where} must be a table or column name (lowercase, digits, _)`)
  return name
}

function path(value: unknown): string {
  if (value === undefined) return DEFAULT_PATH
  if (typeof value !== 'string' || !PATH.test(value) || value.includes('..'))
    fail('path must be an absolute URL path such as /api/privacy (lowercase, no trailing slash)')
  return value
}

function bool(value: unknown, where: string, fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') fail(`${where} must be true or false`)
  return value
}

function integer(
  value: unknown,
  where: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    fail(`${where} must be a whole number from ${min} to ${max}`)
  return value
}

function section(
  value: unknown,
  where: string,
  keys: ReadonlySet<string>,
): Readonly<Record<string, unknown>> {
  const input = value === undefined ? {} : record(value, where)
  known(input, keys, `${where} `)
  return input
}

function known(
  input: Readonly<Record<string, unknown>>,
  keys: ReadonlySet<string>,
  where: string,
): void {
  for (const key of Object.keys(input))
    if (!keys.has(key))
      fail(`${where}has an unknown setting "${safe(key)}"`.replace(/^has/, 'the file has'))
}

function record(value: unknown, where: string): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    fail(`${where} must be an object`)
  return value as Readonly<Record<string, unknown>>
}

/** A key from the config, safe to repeat in a message (the app's own text, but bounded). */
function safe(key: string): string {
  return key.replace(/[^\w.-]/g, '?').slice(0, 64)
}

function fail(detail: string): never {
  throw configError(detail)
}
