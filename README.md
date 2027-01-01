# @strutvane/privacy

[![npm](https://img.shields.io/npm/v/@strutvane/privacy)](https://www.npmjs.com/package/@strutvane/privacy)

**npm:** [`@strutvane/privacy`](https://www.npmjs.com/package/@strutvane/privacy) · **Changelog:** [CHANGELOG.md](CHANGELOG.md) · **Docs:** [strutvane-docs.vercel.app](https://strutvane-docs.vercel.app/)

GDPR tooling for a [Strutvane](https://github.com/vishwajit-vm/strutvane) app: people can download a copy of their personal data, ask for its erasure, and grant or withdraw consent; you declare where personal data lives and how long it is kept. Tenant-scoped, deny by default, and nothing personal in its own audit trail.

> **Not legal advice.** This package gives an app the mechanics that data-protection laws (the EU GDPR, the UK GDPR, India's DPDP Act and others like them) expect: access and portability, erasure, consent records, retention. Whether your app complies depends on what you declare as personal data, the lawful bases you rely on, how long you keep data and why, and your own processes. Ask a lawyer about those; this package can't decide them for you.

| | |
|---|---|
| Package | `@strutvane/privacy` (0.1.0 on npm) |
| Needs | `@strutvane/framework` `^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0` (peer; tested on 0.8.0) |
| Design | [`RFC.md`](./RFC.md) (threat model in §14) |
| License | MIT © Vishwajit Mall |

## Install

```bash
npm install @strutvane/privacy
node strut install:privacy      # config, admin policy, sources provider, migration, .env keys, providers
node strut migrate
```

The installer writes:

- `config/privacy.ts`: the settings below;
- `app/providers/privacy-sources.provider.ts`: where you declare your personal data (it starts with the `users` table);
- `app/policies/privacy-request.policy.ts`: who administers requests (nobody, until you say who);
- the `create_privacy_tables` migration (`privacy_requests`, `privacy_consents`, `privacy_audit`), with the tenant column and PostgreSQL row-level security when the app has teams;
- `PRIVACY_ENABLED`, `PRIVACY_EXPORT_DISK` and `PRIVACY_COOLING_OFF_HOURS` in `.env` and `.env.example`;
- `PrivacyServiceProvider` and `PrivacySourcesProvider` in `bootstrap/providers.ts`.

Running it twice changes nothing; `--tenancy` / `--no-tenancy` overrides the detection. Uninstalling keeps your files and tables (consent proofs and the audit chain are never deleted as a side effect).

## 1. Declare where personal data lives

Nothing is guessed: a table is exported or erased only because a **source** says so. Every source also says what erasure does to it.

```ts
// app/providers/privacy-sources.provider.ts
import { definePrivacySource, PrivacyRegistryToken, tableSource } from '@strutvane/privacy'

app.make(PrivacyRegistryToken).register(
  // The account itself: global (not per team), exported without hidden columns, deleted last.
  tableSource({ name: 'account', table: 'users', scope: 'global', order: 1000, match: (user) => ({ id: user.id }), erase: { strategy: 'delete' } }),
  // Rows that belong to the user.
  tableSource({ name: 'notes', table: 'notes', match: (user) => ({ user_id: user.id }), columns: ['id', 'text', 'created_at'], erase: { strategy: 'delete' },
    retention: { column: 'created_at', days: 365, unit: 'date' } }),
  // Rows to keep, but no longer about anyone.
  tableSource({ name: 'orders', table: 'orders', match: (user) => ({ customer_id: user.id }),
    erase: { strategy: 'anonymise', set: { customer_name: '[erased]', customer_email: null } } }),
  // Data you must keep (say why: it appears in the export and the erasure report).
  tableSource({ name: 'invoices', table: 'invoices', match: (user) => ({ customer_id: user.id }),
    erase: { strategy: 'retain', reason: 'Invoices are kept for 10 years under tax law.' } }),
  // Anything else: an external CRM, files, a search index.
  definePrivacySource({
    name: 'crm',
    description: 'What our CRM holds about you.',
    collect: (user, ctx) => crm.contactFor(user.id, { signal: ctx.signal }),
    erase: { strategy: 'delete', run: (user) => crm.forget(user.id) },
  }),
)
```

| Erase strategy | What happens |
|---|---|
| `delete` | the rows are deleted |
| `anonymise` | the columns in `set` get the fixed values you give; the row stays, and **every column not in `set` keeps its value** |
| `pseudonymise` | the listed `columns` get the user's keyed pseudonym (`user.ref`): rows stay linkable to each other, not to the person |
| `retain` | kept as it is, user id included, with the reason you give |

**What erasure leaves behind is what your sources say, column by column.** Nothing is guessed, in either direction:

- `anonymise` changes only the columns in `set`. A `patients` row anonymised with `set: { name: '[erased]', phone: null, user_id: null }` still has its `sex`, `blood_group` and `date_of_birth`. Put every column that describes the person in `set`, including ones that identify them only in combination (birth date, postcode, a rare diagnosis), or use `delete`.
- **Rows in other tables that point at the person keep that pointer** unless they have a source of their own. If `encounters.patient_user_id` holds the user's id, deleting the `users` row doesn't change it: the id now points nowhere in your database, but backups, logs and other systems can still join on it. For rows you must keep, prefer `pseudonymise` on the id columns (`columns: ['patient_user_id']`) over `retain`: the rows stay, linked to each other but no longer to the person's id. Use `retain` only for data you must keep exactly as it is, and say why.
- The difference matters legally: pseudonymised data (linkable again by whoever holds the key or the other records) is still personal data under the GDPR; only data that can no longer be linked to the person is anonymous. This package can't judge which yours is. Not legal advice.

`node strut privacy:sources` lists what is registered (your inventory). A source without an erase rule is refused when it is defined.

- **`scope`:** `tenant` (default) runs in the request's team; `global` (tables without a tenant column, like `users`) runs outside any team, and only for a user's own request (a team admin can never erase an account that may belong to other teams too). In a tenancy app, a `tenant` table source over a table **without** a tenant column is refused when it runs (it would reach every team's rows): give it `scope: 'global'`. A custom `definePrivacySource` with `scope: 'tenant'` must scope itself by `ctx.tenantId`.
- **`columns`:** what is exported. Columns marked `.hidden()` / `.secret()` in the migration are always left out; a `hidden` list on your model class is not seen, so list the columns for tables that hold secrets (the installer's `account` source does).
- **`order`:** erasure order, ascending (default 100). Put the account last, and the tables that reference it with a foreign key before it.
- **Erasure writes are direct `DELETE`/`UPDATE` statements**, not model saves, so no model events fire: an activity log listening to `*.updated` would otherwise store the erased values as the "before" side.

### Other Strutvane packages

Packages never import each other, so a package can't register a source here itself. There are two ways its data is covered:

**1. The package handles the privacy hooks** (integration map §4, hooks). Every export and erasure runs the built-in source `privacy.packages` (global, order 990, just before the `account` source), which runs two hooks on the framework's hook registry (`HooksToken`), by name:

- `privacy.collect`: a handler adds its section to `data` (one key per package) for the export;
- `privacy.erase`: a handler erases the person's rows on the `db` connection it is given (inside the source's transaction) and adds how many went to `removed`. A handler that throws rolls its writes back and makes the erasure partial (retried, never "completed"). Handlers must be idempotent.

```ts
import { HooksToken } from '@strutvane/framework/core'
import type { PrivacyErasePayload } from '@strutvane/privacy' // types only; a package can copy the shape instead

app.make(HooksToken).on('privacy.erase', async (raw) => {
  const payload = raw as PrivacyErasePayload
  const removed = await deleteMyRows(payload.db, payload.subject.id)
  return { ...payload, removed: payload.removed + removed }
}, { name: 'my-package.privacyErase' })
```

The hooks run only for a user's own request (the source is global), like the `account` source. With no handler, `privacy.packages` reports `erased` with a count of 0.

**2. You declare its tables** with `tableSource`, as for your own tables. Do this for every package that doesn't handle the hooks yet:

```ts
// @strutvane/auth: until it handles privacy.erase (strutvane-auth#70), declare its per-user tables.
// Its user_id columns are text without a foreign key to users, so nothing cascades when the account
// row goes: without these, a deleted user's sessions (IP address, user agent) and team memberships stay.
// The tables have no tenant column: every source here is global. Secrets (token digests, keys) are not exported.
tableSource({ name: 'auth-sessions', table: 'auth_sessions', scope: 'global', order: 980, match: (u) => ({ user_id: u.id }),
  columns: ['method', 'created_at', 'last_activity', 'expires_at', 'ip_address', 'user_agent'], erase: { strategy: 'delete' } }),
tableSource({ name: 'auth-tokens', table: 'personal_access_tokens', scope: 'global', order: 980, match: (u) => ({ user_id: u.id }),
  columns: ['name', 'abilities', 'created_at', 'last_used_at', 'expires_at'], erase: { strategy: 'delete' } }),
tableSource({ name: 'auth-passkeys', table: 'passkeys', scope: 'global', order: 980, match: (u) => ({ user_id: u.id }),
  columns: ['name', 'created_at', 'last_used_at'], erase: { strategy: 'delete' } }),
tableSource({ name: 'auth-recovery-codes', table: 'two_factor_recovery_codes', scope: 'global', order: 980, match: (u) => ({ user_id: u.id }),
  columns: ['seq'], erase: { strategy: 'delete' } }), // how many are left; never the codes
tableSource({ name: 'auth-one-time-links', table: 'auth_one_time_tokens', scope: 'global', order: 980, match: (u) => ({ user_id: u.id }),
  columns: ['purpose', 'created_at', 'expires_at'], erase: { strategy: 'delete' } }),
tableSource({ name: 'auth-team-memberships', table: 'team_members', scope: 'global', order: 980, match: (u) => ({ user_id: u.id }),
  columns: ['team_id', 'role'], erase: { strategy: 'delete' } }),
```

(`user_roles` has a foreign key to `users` with `ON DELETE CASCADE`, so it goes with the account. Pending team invitations are keyed by email address, not user id: erase them with a `definePrivacySource` if you keep them.)

```ts
// @strutvane/comments: author and body
tableSource({ name: 'comments', table: 'comments', match: (u) => ({ author_type: 'user', author_id: u.id }),
  columns: ['id', 'subject_type', 'subject_id', 'body', 'posted_at'],
  erase: { strategy: 'anonymise', set: { body: '', mentions: '[]', author_id: '[erased]' } } }),
tableSource({ name: 'comment-reactions', table: 'comment_reactions', match: (u) => ({ user_type: 'user', user_id: u.id }), erase: { strategy: 'delete' } }),
// @strutvane/activity-log: who did what (pseudonymised), and the history of the user's own record
tableSource({ name: 'activity', table: 'activity_log', match: (u) => ({ causer_type: 'user', causer_id: u.id }), erase: { strategy: 'pseudonymise', columns: ['causer_id'] } }),
tableSource({ name: 'activity-about-me', table: 'activity_log', match: (u) => ({ subject_type: 'users', subject_id: u.id }), erase: { strategy: 'delete' } }),
// The framework's notifications (the in-app bell)
tableSource({ name: 'notifications', table: 'notifications', match: (u) => ({ notifiable_type: 'users', notifiable_id: u.id }), erase: { strategy: 'delete' } }),
```

## 2. Exports (access and portability)

A user asks with `POST /api/privacy/requests { "kind": "export" }`, then confirms with the code mailed to them (`POST …/confirm { "code" }`): an export is all of a person's data, so a stolen session alone must not be enough (`exports.confirmation`: `code` by default, `reauth`, or `none`). A queued job asks every source about that user (and only that user), builds one JSON document, encrypts it with your app key and stores it on a private disk. When it is ready, the user is notified (the in-app bell, by default) and `GET /api/privacy/requests/{id}` answers a `download_url`:

- valid for 10 minutes (`exports.linkMinutes`), signed for that request only;
- for the signed-in user the data is about, and nobody else (not even the admin who asked for it); with `exports.confirmation: 'reauth'` the download asks your re-authentication check again, the strongest setting when your app has one;
- **once**: the first download deletes the file; a ready export no one downloads is deleted after 72 hours (`exports.keepHours`).

A source that throws, times out (`exports.sourceTimeoutSeconds`) or returns something that isn't plain data fails the export (it is retried, then marked `failed`): an incomplete copy is never handed out as "your data". Exports over `exports.maxBytes` (25 MiB) fail too.

## 3. Erasure

1. `POST /api/privacy/requests { "kind": "erasure" }`: a 10-character code is mailed to the user (`users.emailColumn` in `users.table`).
2. `POST /api/privacy/requests/{id}/confirm { "code": "K7Q2M9XC4D" }`: wrong codes count; 5 cancel the request; codes expire after 30 minutes.
3. The erasure is **scheduled** 72 hours later (`erasure.coolingOffHours`, `0` for at once). The user is notified and can cancel until then (`POST …/cancel`).
4. Then every source erases, in order, each in its own transaction (once started, it can no longer be cancelled). If one fails, the others still run, the request reports a **partial erasure** (never "completed") and is retried; after 3 runs it is `failed` for an admin to look at. When it completes, the user's id is removed from their privacy requests (only a pseudonym stays) and their consent records are pseudonymised (the proof of consent survives without identifying them), and their open exports are cancelled and deleted.

Instead of a mailed code, the app can confirm with its own "signed in again recently" check:

```ts
// config/privacy.ts: erasure: { confirmation: 'reauth' }
// a provider's register():
import { type PrivacyReauth, PrivacyReauthToken } from '@strutvane/privacy'

const reauth: PrivacyReauth = {
  // ctx is the request's HttpContext. Answer true only if its user re-authenticated recently.
  async recentlyAuthenticated(ctx) {
    return myReauthCheck(ctx, { withinMinutes: 15 }) // your app's own check
  },
}
app.container.value(PrivacyReauthToken, reauth)
```

`@strutvane/privacy` doesn't ship the check itself: an add-on never imports another add-on, so it can't read `@strutvane/auth`'s session. `myReauthCheck` stands for your app's own function. Only a literal `true` confirms; any other answer, or a check that throws, refuses with `privacy_reauth_required`. With `reauth` and nothing bound, the boot fails.

## 4. Consent

```ts
// config/privacy.ts
consent: { purposes: { newsletter: { version: '2026-12', description: 'Product news by email' } } },
```

`GET /api/privacy/consents` lists the purposes with the user's choice; `PUT /api/privacy/consents/newsletter { "granted": false }` records a choice (history is append-only). In code:

```ts
import { PrivacyToken } from '@strutvane/privacy'
if (await app.make(PrivacyToken).hasConsent(user, 'newsletter')) await sendNewsletter(user)
```

A grant counts only for the purpose's current `version`: change it when the wording changes, and people are asked again. Listen to `privacy.consent.changed` to react (stop a mailing list).

## 5. Retention

Each source may carry a retention rule (`tableSource`'s `retention: { column, days, unit: 'ms' | 'seconds' | 'date' }`, or `retention: { days, prune(cutoff) }`); `retention.sources.<name>` in `config/privacy.ts` overrides the days, `null` turns a rule off. `node strut privacy:prune` applies them, deletes expired exports, cancels unconfirmed erasures and deletes finished requests after `retention.requestsDays` (365). It is scheduled daily, and `node strut privacy:process` (due exports and erasures the queue didn't run) every 15 minutes.

**With teams (tenancy):** the per-team work needs `--tenant=<uuid>` (repeatable), because the framework can't list tenants yet. `privacy:process` is not scheduled for you, and the scheduled `privacy:prune` covers global sources only; schedule both per team, for example `schedule.command('privacy:prune', ['--tenant=…']).daily()`. The boot warns until you do. If the privacy tables were migrated before teams were switched on, they lack the tenant column and every request is refused (`503`, logged): add the column in a migration.

## 6. The admin side

People who handle requests for others (a privacy officer answering an email) use `/api/privacy/admin/requests` once `app/policies/privacy-request.policy.ts` allows them:

| Method | Allows |
|---|---|
| `viewAny(user)` | list and read the team's requests (statuses and reports, never data or links) |
| `create(user, { kind, userId })` | file a request for a user: check that the user belongs to the admin's team |
| `cancel(user, { request })` | cancel a request before it runs |

Confirming as an admin needs both `viewAny` and `create`. An admin's erasure (or export) is confirmed with a code mailed to the admin, has the same cooling-off, and in a team reaches only that team's data. An admin's export is downloadable only by the user it is about.

## The API

Under `/api/privacy` (the `api` middleware group: CSRF for cookie sessions, `throttle:api`); every route needs a signed-in user.

| Request | Answer |
|---|---|
| `GET /requests` | your requests |
| `POST /requests` `{ kind: 'export' \| 'erasure' }` | `202`, the request |
| `GET /requests/{id}` | the request (+ `download_url` while an export is ready) |
| `POST /requests/{id}/confirm` `{ code }` | `scheduled` |
| `POST /requests/{id}/cancel` | `cancelled` |
| `GET /requests/{id}/download?expires&signature` | the JSON file, once |
| `GET /consents`, `PUT /consents/{purpose}` `{ granted }` | purposes and choices |
| `GET /admin/requests?status=&cursor=&limit=`, `GET /admin/requests/{id}` | `viewAny` |
| `POST /admin/requests` `{ kind, user_id }` | `create` |
| `POST /admin/requests/{id}/confirm`, `…/cancel` | the admin who asked / `cancel` |

Errors are RFC 9457 problems with stable codes (`privacy_not_found`, `privacy_request_open`, `privacy_confirmation_failed`, `privacy_link_invalid`, `privacy_export_gone`, `privacy_rate_limited`…). Another user's request, another team's and a missing one are the same `404`. Requests are limited per user (5 per hour for creating, confirming, cancelling and downloading; 30 consent changes per minute).

## Configuration

`config/privacy.ts` (every key has a safe default; unknown keys stop the boot):

| Key | Default | |
|---|---|---|
| `enabled` | `PRIVACY_ENABLED`, `true` | |
| `users` | `{ type: 'user', table: 'users', emailColumn: 'email' }` | who the data subjects are |
| `exports.disk` | `PRIVACY_EXPORT_DISK`, `local` | a private disk (a public one stops the boot) |
| `exports.confirmation` | `code` | or `reauth`, `none` |
| `exports.linkMinutes` / `keepHours` / `maxBytes` / `sourceTimeoutSeconds` | `10` / `72` / 25 MiB / `60` | |
| `erasure.confirmation` | `code` | or `reauth` |
| `erasure.codeMinutes` / `maxAttempts` / `coolingOffHours` | `30` / `5` / `PRIVACY_COOLING_OFF_HOURS`, `72` | |
| `erasure.mailer` | the default mailer | |
| `consent.purposes` | `{}` | `{ name: { version, description } }` |
| `retention.requestsDays` / `retention.sources` | `365` / `{}` | |
| `notifications.via` | `['database']` | `[]` for none |
| `rateLimits.requests` / `consents` | `5` per hour / `30` per minute | |
| `path` | `/api/privacy` | |

## Security notes

- **Only the subject's data:** no self-service request names a user; sources are asked about one user; the download belongs to that user.
- **At rest:** exports are encrypted (AES-256-GCM, keys from `APP_KEY`, bound to the request id) on a private disk, under keys built from the request id and random bits only.
- **Audit:** `privacy_audit` is a keyed hash chain without personal data (pseudonyms and counts). `node strut privacy:audit-verify` finds edited, deleted or reordered rows (exit code 3) and prints the chain's head: keep it somewhere else and compare, because rows cut off the end leave a shorter chain that still verifies. On PostgreSQL, grant your runtime role `INSERT` but not `UPDATE`/`DELETE` on it.
- **Pseudonyms** are HMACs under a key derived from `APP_KEY`: `app.make(PrivacyToken).privacyRef('user', '42')` gives the one for a user, so an auditor can find their records.
- **Logs** carry error names, codes and request ids, never messages or data.
- **Users in several teams:** bind `PrivacyTenantsToken` (`tenantsOf(user)`) so a user's own export or erasure covers all of them.

## Not in 0.1

The UI (settings pages, the admin page, a cookie banner); files inside exports (one JSON document for now); an inventory generated from column markers (needs the framework's personal-data metadata); crypto-shredding; legal holds beyond `retain`. See RFC §2 and §11.

## Author

Strutvane is created and maintained by **Vishwajit Mall** — [@vishwajitvm](https://github.com/vishwajitvm) · vishwajitmall50@gmail.com

Trademarks: see [TRADEMARKS.md](TRADEMARKS.md).
