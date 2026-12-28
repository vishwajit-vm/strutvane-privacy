/**
 * The files `node strut install:privacy` writes into an app: `config/privacy.ts`, the admin
 * policy, the app's sources provider and the migration for `privacy_requests`,
 * `privacy_consents` and `privacy_audit`. The app owns them afterwards (the Laravel way).
 *
 * The migration's file name carries a fixed timestamp, so installing twice (or in any order with
 * other packages) never creates a second copy: the installer only writes it when it is missing.
 *
 * @module
 */

/** Where the installer writes the config file, relative to the app root. */
export const CONFIG_PATH = 'config/privacy.ts'

/** Where the installer writes the admin policy. */
export const POLICY_PATH = 'app/policies/privacy-request.policy.ts'

/** Where the installer writes the app's sources provider. */
export const SOURCES_PATH = 'app/providers/privacy-sources.provider.ts'

/** The migration's file name (without folder). */
export const MIGRATION_FILE_NAME = '2026_12_13_000300_create_privacy_tables.ts'

/** Where the installer writes the migration, relative to the app root. */
export const MIGRATION_PATH: string = `database/migrations/${MIGRATION_FILE_NAME}`

/**
 * The config file's source: plain data read from `.env`, so it can be cached with
 * `node strut config:cache`.
 *
 * @example
 * await fs.write(CONFIG_PATH, CONFIG_SOURCE)
 */
export const CONFIG_SOURCE: string = `// Privacy (@strutvane/privacy): personal-data export and erasure, consent records, retention.
// This package gives your app the mechanics data-protection laws (GDPR, UK GDPR, DPDP…) expect.
// It is NOT legal advice: what you declare, how long you keep data and why are your decisions.
//
// Where personal data lives is declared in code, as sources: see
// app/providers/privacy-sources.provider.ts. Admins are decided in
// app/policies/privacy-request.policy.ts (nobody until you say who).
import { defineConfig } from '@strutvane/framework'

export default defineConfig((env) => ({
  enabled: env.boolean('PRIVACY_ENABLED', true),
  /** Who the data subjects are, and where their email address is (for confirmation codes). */
  users: { type: 'user', table: 'users', emailColumn: 'email' },
  exports: {
    /** A private disk from config/filesystems.ts (never a public one). */
    disk: env.string('PRIVACY_EXPORT_DISK', 'local'),
    /** How long a download link works, in minutes. */
    linkMinutes: 10,
    /** How long a ready export is kept before it is deleted, in hours. */
    keepHours: 72,
    /** The largest export, in bytes. */
    maxBytes: 25 * 1024 * 1024,
    /** The longest one source may take, in seconds. */
    sourceTimeoutSeconds: 60,
    /**
     * An export is all of a person's data, so a stolen session must not be enough: 'code' mails
     * a code to confirm (default), 'reauth' uses PrivacyReauthToken, 'none' skips it.
     */
    confirmation: 'code',
  },
  erasure: {
    /**
     * 'code': a code is mailed to the person asking (default). 'reauth': your app binds
     * PrivacyReauthToken with its own "signed in again recently" check.
     */
    confirmation: 'code',
    codeMinutes: 30,
    maxAttempts: 5,
    /** Hours between confirmation and erasure; the user can cancel meanwhile (0 = at once). */
    coolingOffHours: env.integer('PRIVACY_COOLING_OFF_HOURS', 72),
  },
  consent: {
    /**
     * Purposes people can agree to, for example:
     * newsletter: { version: '2026-12', description: 'Product news by email' }
     * Change the version when the wording changes: earlier grants then no longer count.
     */
    purposes: {},
  },
  retention: {
    /** Days a finished privacy request is kept. */
    requestsDays: 365,
    /** Days per source, overriding the source's own rule (null turns it off). */
    sources: {},
  },
  /** Channels for "your export is ready" and "your erasure is scheduled" ([] for none). */
  notifications: { via: ['database'] },
  /** Per user: privacy requests per hour, consent changes per minute. */
  rateLimits: { requests: 5, consents: 30 },
  path: '/api/privacy',
}))
`

/**
 * The admin policy's source: denies everyone until the app says who administers requests.
 *
 * @example
 * await fs.write(POLICY_PATH, POLICY_SOURCE)
 */
export const POLICY_SOURCE: string = `// Who may administer privacy requests (@strutvane/privacy). Deny by default: nobody may, until
// you say who. Users always manage their own requests; this policy is only for acting on others.
import type { AuthUser } from '@strutvane/framework'

interface CreateContext {
  readonly kind: 'export' | 'erasure'
  readonly userId: string
}

export default class PrivacyRequestPolicy {
  /** List and read the team's requests (statuses and reports; never data or download links). */
  viewAny(user: AuthUser | null): boolean {
    // For example: return user !== null && user.roles.includes('privacy-officer')
    void user
    return false
  }

  /** File a request for someone. Check that userId belongs to the admin's own team. */
  create(user: AuthUser | null, context: CreateContext): boolean {
    void user
    void context
    return false
  }

  /** Cancel a request before it runs. */
  cancel(user: AuthUser | null, context: { readonly request: object }): boolean {
    void user
    void context
    return false
  }
}
`

/**
 * The app's sources provider: where the app declares the personal data it holds.
 *
 * @example
 * await fs.write(SOURCES_PATH, SOURCES_SOURCE)
 */
export const SOURCES_SOURCE: string = `// Where your app keeps personal data (@strutvane/privacy). Every table that holds data about a
// person needs a source here: exports read them, erasures erase them, nothing is guessed.
// node strut privacy:sources lists what is registered.
//
// tableSource covers one table; definePrivacySource anything else (an external CRM, files).
// Every source says what erasure does: 'delete', 'anonymise' (set columns to fixed values),
// 'pseudonymise' (replace ids with a keyed pseudonym) or 'retain' with the legal reason.
import { type Application, ServiceProvider } from '@strutvane/framework'
import { PrivacyRegistryToken, tableSource } from '@strutvane/privacy'

export class PrivacySourcesProvider extends ServiceProvider {
  override boot(app: Application): void {
    app.make(PrivacyRegistryToken).register(
      // The account itself, deleted last. Only the listed columns are exported: list what is
      // personal data and never secrets (columns marked .hidden() or .secret() in the migration
      // are left out anyway; a hidden list on your model class is not seen here).
      // Tables that reference users with a foreign key need their own sources (with a lower
      // order), or the delete fails and the erasure is reported as partial.
      tableSource({
        name: 'account',
        description: 'Your account: name, email address and settings.',
        table: 'users',
        scope: 'global',
        order: 1000,
        match: (user) => ({ id: user.id }),
        columns: ['id', 'name', 'email', 'email_verified_at'],
        erase: { strategy: 'delete' },
      }),
      // More examples (uncomment what your app has):
      // A table without a tenant column holds every team's rows: give its source scope: 'global'.
      // tableSource({ name: 'notifications', table: 'notifications', match: (u) => ({ notifiable_type: 'users', notifiable_id: u.id }), erase: { strategy: 'delete' } }),
      // tableSource({ name: 'comments', table: 'comments', match: (u) => ({ author_type: 'user', author_id: u.id }), erase: { strategy: 'anonymise', set: { body: '', mentions: '[]', author_id: '[erased]' } } }),
      // tableSource({ name: 'activity', table: 'activity_log', match: (u) => ({ causer_type: 'user', causer_id: u.id }), erase: { strategy: 'pseudonymise', columns: ['causer_id'] } }),
    )
  }
}
`

/**
 * The migration's source. With tenancy on (`config/tenancy.ts` says `enabled: true`), every table
 * gets the tenant column, so the ORM scopes it and PostgreSQL enables row-level security for it
 * (ADR-0007), and its indexes lead with the tenant.
 *
 * @example
 * await fs.write(MIGRATION_PATH, migrationSource(false))
 */
export function migrationSource(tenancy: boolean, column = 'tenant_id'): string {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(column))
    throw new TypeError('The tenant column must be a lowercase column name, such as tenant_id.')
  const tenant = tenancy ? `        t.tenant('${column}')\n` : ''
  const lead = tenancy ? `'${column}', ` : ''
  return `import { migration } from '@strutvane/framework/schema'

// Privacy (@strutvane/privacy). Times are epoch milliseconds. { internal: true }: no API resource
// and no admin screen of their own.
// - privacy_requests: exports and erasures. user_id is cleared when the user's erasure completes
//   (subject_ref, a keyed pseudonym, stays). confirm_hash is a keyed hash (HMAC) of a mailed code.
// - privacy_consents: the append-only consent history.
// - privacy_audit: a tamper-evident chain without personal data (seq, prev_hash, hash). On
//   PostgreSQL, grant the runtime role INSERT but not UPDATE/DELETE on it.
export default migration({
  up(schema) {
    schema.create(
      'privacy_requests',
      (t) => {
        t.id()
${tenant}        t.string('kind', 16)
        t.string('status', 32)
        t.string('user_type', 32)
        t.string('user_id', 128).nullable()
        t.string('subject_ref', 64)
        t.string('requested_by', 16)
        t.string('requester_type', 32).nullable()
        t.string('requester_id', 128).nullable()
        t.string('scope', 16)
        t.string('confirm_hash', 64).nullable()
        t.bigInteger('confirm_expires_at').nullable()
        t.integer('confirm_attempts')
        t.integer('run_attempts')
        t.bigInteger('requested_at')
        t.bigInteger('confirmed_at').nullable()
        t.bigInteger('scheduled_for').nullable()
        t.bigInteger('started_at').nullable()
        t.bigInteger('finished_at').nullable()
        t.bigInteger('expires_at').nullable()
        t.bigInteger('downloaded_at').nullable()
        t.string('file_key', 255).nullable()
        t.bigInteger('file_bytes').nullable()
        t.text('report').nullable()
        t.index([${lead}'user_type', 'user_id'])
        t.index([${lead}'status'])
      },
      { internal: true },
    )
    schema.create(
      'privacy_consents',
      (t) => {
        t.id()
${tenant}        t.string('user_type', 32)
        t.string('user_id', 128)
        t.string('purpose', 64)
        t.boolean('granted')
        t.string('version', 32)
        t.string('source', 16)
        t.bigInteger('recorded_at')
        t.index([${lead}'user_type', 'user_id', 'purpose'])
      },
      { internal: true },
    )
    schema.create(
      'privacy_audit',
      (t) => {
        t.id()
${tenant}        t.bigInteger('seq')
        t.string('event', 32)
        t.string('request_id', 32).nullable()
        t.string('subject_ref', 64)
        t.string('actor_kind', 16)
        t.string('actor_ref', 64).nullable()
        t.text('details')
        t.bigInteger('recorded_at')
        t.string('key_id', 32)
        t.string('prev_hash', 64)
        t.string('hash', 64)
        t.unique([${lead}'seq'])
        t.index([${lead}'subject_ref'])
      },
      { internal: true },
    )
  },
  down(schema) {
    schema.dropIfExists('privacy_audit')
    schema.dropIfExists('privacy_consents')
    schema.dropIfExists('privacy_requests')
  },
})
`
}
