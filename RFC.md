# RFC (draft): `@strutvane/privacy` 0.1, personal-data export, erasure, consent and retention

- **Status:** Draft, written with the 0.1 implementation (branch `feat/privacy-0.1`). The coordinator ports it to the hub as the next free RFC number.
- **Created:** 2026-12-13
- **Affects:** new add-on `@strutvane/privacy` only. No framework change; the framework gaps it found are listed in §11.
- **Blueprint:** hub package checklist item 24 ("GDPR data export, erasure, consent and retention"), `docs/research/2026-11-14-package-catalogue-v2.md` §24 (purpose, security bullets) and §2.2 (F2, F3, F10, F18, F19), open question 8 (activity-log erasure), `docs/12-security-model.md` §9 (privacy: erasure that keeps audit integrity).
- **Related:** ADR-0007 (tenancy and RLS), ADR-0008 (only a literal `true` allows), ADR-0022 (logging), RFC-0002 (storage), RFC-0003 (problems and messages), RFC-0006 (queues), integration map §2–5, the `@strutvane/activity-log` and `@strutvane/comments` RFCs (their tables hold personal data).
- **Not legal advice.** This package gives an app the mechanics GDPR (and laws like it: UK GDPR, India's DPDP Act) expect; whether an app complies depends on what it declares, its retention periods, its lawful bases and its processes. The README says so on top.

## 1. Summary

A user can ask, from inside the app, for a copy of their personal data or for its erasure, and can grant or withdraw consent for declared purposes. An operator can do the same on a user's behalf behind a policy. The app and its packages **declare** where personal data lives; the package never guesses tables.

```ts
// app/providers/privacy-sources.provider.ts (written by the installer, owned by the app)
registry.register(
  tableSource({ name: 'profile', table: 'users', scope: 'global', key: 'id', match: (user) => ({ id: user.id }), erase: { strategy: 'delete' }, order: 1000 }),
  tableSource({ name: 'comments', table: 'comments', match: (user) => ({ author_type: 'user', author_id: user.id }), erase: { strategy: 'anonymise', set: { body: '', mentions: '[]' } } }),
  definePrivacySource({ name: 'crm-notes', collect: (user) => crm.notesAbout(user.id), erase: { strategy: 'delete', run: (user) => crm.forget(user.id) } }),
)
```

```text
POST /api/privacy/requests                 { "kind": "export" }   → 202, a queued job builds the export
GET  /api/privacy/requests/5               → { status: "ready", download_url: "…?expires=…&signature=…" }  (10 minutes)
GET  /api/privacy/requests/5/download?…    → the JSON file, once, to that user only
POST /api/privacy/requests                 { "kind": "erasure" }  → 202, a code is mailed to the user
POST /api/privacy/requests/6/confirm       { "code": "K7Q2…" }    → scheduled in 72 hours (cancellable)
PUT  /api/privacy/consents/newsletter      { "granted": false }
```

The defaults are the ones a privacy feature can't get wrong: **only the subject's own data** (sources are asked about one subject, and the download belongs to that subject only), **deny by default** for the admin side, **tenant-scoped** (ORM scope plus RLS), **fail closed** (a source that throws fails the export; an erasure that can't finish is reported as partial, never as done), **irreversible actions need proof and time** (re-authentication or a mailed code, then a cooling-off period), and **nothing personal in the audit trail** (keyed pseudonyms and counts only, in a hash chain).

## 2. Scope of 0.1

| In | How |
|---|---|
| the source registry (`definePrivacySource`, `tableSource`) | §3 |
| export (Art. 15 access, Art. 20 portability): confirmed like an erasure (a mailed code by default), queued job, encrypted JSON on a private disk, one-time signed download for the subject | §4 |
| erasure (Art. 17): confirmation, cooling-off, per-source strategy, idempotent job, partial-failure report | §5 |
| a tamper-evident audit chain without personal data | §6 |
| consent purposes in config, per-user grant/withdraw history | §7 |
| retention rules per source and the scheduled `privacy:prune` | §8 |
| the JSON API (self-service and admin), rate limits | §9 |
| commands `privacy:sources`, `privacy:process`, `privacy:prune`, `privacy:audit-verify` | §8, §5, §6 |
| installer | §12 |

**Not in 0.1:** the UI ("Download my data" / "Delete my account" in user settings and a "Privacy requests" admin page need ui's shell slots U6 and package pages; the API is ready for them); the cookie-consent banner (a UI concern, U6); an inventory generated from `.personal()` column markers and a "new personal column without an eraser" report (need the framework's F2 metadata flag and F3 `schema.migrated` hook, §11); files inside exports (a zip with uploads needs a file-collection contract with `@strutvane/storage`/media-library: 0.1 exports one JSON document); crypto-shredding (per-subject keys; catalogue open question 8); legal holds as a first-class object (0.1 has the `retain` strategy with a reason, §5); `privacy:export {user}` / `privacy:erase {user}` CLI commands (the admin API covers operators).

## 3. Sources: where personal data lives

A **source** is one named place that holds personal data about a user. Nothing is discovered by guessing: a table is only exported or erased because something registered a source for it.

```ts
interface PrivacySource {
  name: string                         // /^[a-z][a-z0-9_.-]{0,63}$/, unique
  description?: string                 // shown by privacy:sources and in the export
  scope?: 'tenant' | 'global'          // default 'tenant' (see "Tenancy" below)
  order?: number                       // erasure order, ascending (default 100; the account itself last)
  collect(subject, ctx): unknown       // JSON data about the subject (plain objects, arrays, strings, numbers, booleans, null, Date, bigint)
  erase:
    | { strategy: 'delete' | 'anonymise' | 'pseudonymise', run(subject, ctx): Promise<number | void> }
    | { strategy: 'retain', reason: string }   // a legal obligation (invoices for tax law) keeps the data, and says why
  retention?: { days: number, prune(cutoff, ctx): Promise<number> }
}
```

`subject` is `{ type, id, ref }`: the user's type and id and `ref`, a keyed pseudonym (HMAC-SHA256 of `type:id` under a key derived from `APP_KEY`), so a `pseudonymise` source can replace an id with something stable that identifies no one without the key. `ctx` is `{ requestId, kind, tenantId, signal, now }`.

**Every source must say what erasure does.** A source without `erase` is refused when it is defined (fail closed: the catalogue's "`privacy:erase` refuses tables with no registered eraser" moved to definition time, so a missing eraser can't wait until someone asks). Keeping data is allowed, but explicitly (`retain`, with the reason in the report and the export).

**Registration** is through the container (`PrivacyRegistryToken`, integration map §2): the app registers its sources in a provider's `boot()` (the installer writes `app/providers/privacy-sources.provider.ts` with the `users` source), and any package may register its own (a package that owns user data is the right place to declare it). Duplicate names are refused.

**`tableSource`** covers the common case, one table:

| Option | Meaning |
|---|---|
| `table`, `match(subject)` | rows whose columns equal the values `match` returns (equality only, at least one column; values bound as parameters) |
| `columns` | the exported columns (default: every column the model would serialise; hidden and secret columns never) |
| `key` | the key column, for stable order and paging (default `id`) |
| `erase` | `{ strategy: 'delete' }`, `{ strategy: 'anonymise', set: { column: value } }`, `{ strategy: 'pseudonymise', columns: ['author_id'] }` (each set to `subject.ref`), or `retain` |
| `retention` | `{ column, days, unit: 'ms' \| 'seconds' \| 'date' }`: rows older than `days` are deleted by `privacy:prune` (all users, not one subject) |
| `maxRows` | the most rows one export takes from the table (default 10,000; more fails the export rather than cutting it short) |

Reads go through the ORM (tenant scope, RLS, and the columns marked `.hidden()` or `.secret()` in the migration). A `hidden` list on the app's own model class is not seen (the framework has no table → class registry on 0.4.2, §11): list `columns` (the installer's `account` source does). **Erasure writes are direct statements** (`DELETE` / `UPDATE … WHERE`), with an explicit tenant condition and the tenant set for the transaction (RLS), because ORM writes fire model events, and an activity log that listens to `comment.updated` would store the erased text as the "before" value. Erasing must not make a copy.

**Integration with other add-ons** (they never import each other; the app, or the package itself, declares a source):

| Package | Personal data | Suggested source |
|---|---|---|
| `@strutvane/comments` | `comments` (author, body, mentions), `comment_reactions` (user) | `tableSource({ name: 'comments', table: 'comments', match: (u) => ({ author_type: 'user', author_id: u.id }), columns: ['id', 'subject_type', 'subject_id', 'body', 'posted_at'], erase: { strategy: 'anonymise', set: { body: '', mentions: '[]', author_id: '[erased]' } } })`, plus `comment_reactions` with `delete`. Mentions of the user inside other people's comments are `<@id>` tokens: the id stays, but the user row it pointed to is gone |
| `@strutvane/activity-log` | `activity_log` (`causer_id`, and `properties` with before/after values) | `pseudonymise` on `causer_id` (answers catalogue open question 8 for 0.1: actor pseudonymisation, not crypto-shredding); entries *about* the user's own record contain their attribute values, so the app either deletes entries whose subject is the user's record (`match: (u) => ({ subject_type: 'users', subject_id: u.id })`, `delete`) or keeps them with `retain` and a reason |
| framework notifications | `notifications` (`notifiable_type`, `notifiable_id`, `data`) | `tableSource({ name: 'notifications', table: 'notifications', match: (u) => ({ notifiable_type: 'users', notifiable_id: u.id }), erase: { strategy: 'delete' } })` |
| the users table | the account | `scope: 'global'`, `order: 1000` (last), `delete` or `anonymise` |

**Tenancy.** A request lives in the tenant it was made in (the ORM's tenant scope; RLS on PostgreSQL). `tenant` sources run in that tenant (`runWithTenant`), so a tenant's export or erasure only ever touches that tenant's rows. `global` sources (the users table) run outside any tenant, and only when the subject asked themselves or the request has no tenant (a platform operator): **a tenant admin can never export or erase a global account**, which may belong to other tenants too. An app whose users belong to several tenants binds `PrivacyTenantsToken` (`tenantsOf(subject)`): a self-service request then runs the `tenant` sources in each of the user's tenants, so "delete my account" reaches all of them.

A `tenant` source whose table has **no** tenant column would reach every tenant's rows from inside one tenant (a team admin erasing a profile shared by all teams). `tableSource` refuses that when it runs in a tenant (the export fails closed, the erasure reports the source as failed): such a table needs `scope: 'global'`. A custom `definePrivacySource` with `scope: 'tenant'` must scope itself by `ctx.tenantId`.

## 4. Export

1. `POST /requests { kind: 'export' }` (or an admin's request for a user) creates the request. An export is the whole of a person's data, so a stolen session must not be enough: by default (`exports.confirmation: 'code'`) it waits `awaiting_confirmation` for the code mailed to the person who asked, exactly like an erasure (§5); `reauth` uses the app's re-authentication check; `none` skips confirmation. Once confirmed it is `pending` and the `privacy.export` job is dispatched. One open export per user and tenant: another request while one is open is `409 privacy_request_open` (the answer names the open request's id); two requests filed at the same moment keep only the older one.
2. The job claims the request (`pending → running`, one conditional `UPDATE`, so a redelivered job never runs twice in parallel; a `completed` one is a no-op), then asks every source for the subject's data, in order, each with a timeout (`exports.sourceTimeoutSeconds`, default 60; the source gets an `AbortSignal`).
3. **Fail closed:** a source that throws, times out or returns something that isn't plain data fails the whole export (`failed`, with the source's name and an error code in the report): an incomplete copy would be presented as "your data". The queue retries (3 tries, backoff); the next try starts from scratch.
4. **Bounded:** the document is measured while it is built; past `exports.maxBytes` (default 25 MiB, at most 512 MiB) the export fails with `export_too_large` and nothing is stored. Each source is told the bytes left (`ctx.maxBytes`; a custom source should stop once it would pass it), and `tableSource` measures row by row, so a huge table fails early instead of being read into memory first. A global section left out of a tenant admin's export is listed as `skipped: 'not_in_scope'`, so the copy doesn't read as complete.
5. The document is one JSON file: `{ format: 'strutvane.privacy.export/1', generated_at, subject: { type, id }, tenant, sources: { <name>: { description, data } | { description, retained: <reason> } } }`. It is **encrypted at rest** with the app's encrypter (AES-256-GCM, keys from `APP_KEY`, the purpose bound to the request id, so a file can't be swapped for another request's) and written to the private disk `exports.disk` (default `local`; a public disk stops the boot) under a key the package builds from the request id and 128 random bits only (`privacy-exports/<id>-<hex>.json.enc`, inside the tenant's prefix): nothing from a request reaches a path, and a stored key that doesn't match that pattern is refused before any read.
6. The request becomes `ready` with `expires_at` (`exports.keepHours`, default 72). The user is told through the framework's notifications (`privacy-export-ready`, pointers only, over `notifications.via`, default the in-app bell).

**Download.** `GET /requests/{id}` answers a `download_url` while the export is `ready`: the download route signed with the app's `UrlSigner` for that request only (`purpose: privacy:download:<id>`), valid for `exports.linkMinutes` (default 10). With `exports.confirmation: 'reauth'` the download asks the re-authentication check again (a session taken over after the export was confirmed still can't take the copy); with `code`, the link relies on the signed-in session, so `reauth` is the stronger choice where the app has it. The download needs **all** of: a valid signature and expiry, a signed-in user who **is the subject** (an admin who requested an export for someone can't download it), the export still `ready` and not expired, and the **single-use claim**: one conditional `UPDATE … SET downloaded_at WHERE downloaded_at IS NULL`, atomic across servers (the framework's one-time links are per process by default, §11). The file is then read, decrypted, deleted from the disk, and sent as `application/json` (`attachment`, `no-store`, `nosniff`). A `HEAD` never claims. A failed transfer means a new export: the file is gone on purpose.

## 5. Erasure

1. `POST /requests { kind: 'erasure' }` creates the request `awaiting_confirmation`. One open erasure per user and tenant.
2. **Confirmation** (`erasure.confirmation`):
   - `code` (default): a 10-character code (50 bits, Crockford base 32) is mailed to the acting user's address (read from `users.table` / `users.emailColumn`) through the framework's mailer, never stored (its keyed hash is), valid for `erasure.codeMinutes` (default 30; codes are HMACs under a key derived from `APP_KEY`, so a `key:rotate` meanwhile invalidates open codes: ask again). `POST /requests/{id}/confirm { code }` checks it in constant time; 5 wrong codes cancel the request. A hijacked session can't erase an account without the mailbox. If the mail can't be sent, the request is cancelled and the answer is `503`.
   - `reauth`: the app binds `PrivacyReauthToken` (`recentlyAuthenticated(ctx)`, for example from `@strutvane/auth`'s password confirmation), and the request is confirmed when it answers a literal `true`; otherwise `403 privacy_reauth_required`. With `reauth` and nothing bound, the boot fails.
3. **Cooling-off:** a confirmed erasure is `scheduled` for `erasure.coolingOffHours` later (default 72, `0` runs at once, at most 720). Until then the user (or an admin with `cancel`) can cancel it, and the user is told (`privacy-erasure-scheduled`; an admin's cancellation is notified too, `privacy-request-cancelled`). Once a run has started, the erasure can't be cancelled any more (data may already be gone): it completes or is reported failed. The `privacy.erase` job is dispatched delayed; it does nothing before `scheduled_for` (the `sync` queue runs delayed jobs at once), and `privacy:process` (scheduled every 15 minutes) runs due erasures the connection can see, so either path gets there and neither runs early.
4. **Running** (idempotent): the job claims the request (`scheduled → running`), then runs every source's `erase` in `order`, each in its own transaction, recording `{ name, strategy, status, count }`. A source that throws is recorded as `failed` (its error name and code only) and the others still run (each is independent, and the subject asked for erasure). Any failure makes the request `failed` with the per-source report (**partial erasure is reported, never "completed"**), and the job throws so the queue retries; sources must be idempotent (erasing erased data is a no-op, and the built-in strategies are). An admin sees the report; a new erasure request runs everything again.
5. **Afterwards**, in each tenant the erasure reached: the subject's open exports are cancelled and their files deleted (a copy must not outlive the erasure; an export still being built is never made ready once its subject is erased), the subject's request rows keep only `subject_ref` (their user id is cleared), consent records are pseudonymised (the proof of consent survives without the identifier: Art. 7(1)), and the audit chain gets `erasure.completed`. The aftermath runs before the request is marked completed, so if it fails the run is retried like a failed source. Only the run that still holds the request writes the outcome: a run that was taken over (its worker went quiet for 30 minutes) never writes "completed" over another run's.

## 6. The audit chain

`privacy_audit` records every request event (`request.created`, `request.confirmed`, `request.cancelled`, `export.completed`, `export.failed`, `export.downloaded`, `export.expired`, `erasure.completed`, `erasure.failed`) with **no personal data**: the subject and the actor as keyed pseudonyms (`subject_ref`, `actor_ref`), the actor's kind (`self`, `admin`, `system`), the request id, and details limited to source names, strategies, statuses, counts and error codes.

**Tamper-evident:** each row carries `seq` (1, 2, 3… per tenant, unique, so two writers can't fork the chain: the loser retries), `prev_hash` and `hash = HMAC-SHA256(k, canonical row ‖ prev_hash)`, with `k` derived from `APP_KEY` (the key id is stored, so `key:rotate` keeps old rows verifiable). Editing, deleting or reordering a row breaks the chain, and rewriting the chain needs the key, not just database access. **Limitation:** cutting rows off the end (or all of them) leaves a shorter chain that still verifies; `privacy:audit-verify` prints the head (last `seq` and hash) so it can be recorded somewhere else (a ticket, logs shipped off the server) and compared. `node strut privacy:audit-verify [--tenant=<uuid>]` walks it and names the first broken `seq`. An auditor proves "user 42's erasure ran" by computing the pseudonym for `user:42` (`privacyRef()` on `PrivacyToken`) and finding it in the chain. On PostgreSQL, granting the runtime role `INSERT` but not `UPDATE`/`DELETE` on `privacy_audit` makes the chain append-only in the database too (documented; the migration doesn't change grants).

## 7. Consent

Purposes are declared in config, with a version:

```ts
consent: { purposes: { newsletter: { version: '2026-12', description: 'Product news by email' } } }
```

`GET /consents` answers every purpose with the user's current state; `PUT /consents/{purpose} { granted }` appends a record `{ purpose, granted, version, recorded_at, source: 'self' }` (history is append-only: a withdrawal is a new row, Art. 7(3)). A grant counts only for the purpose's **current version**: when the wording changes, the version changes and the user is asked again (`current: false` until then). App code asks `app.make(PrivacyToken).hasConsent(user, 'newsletter')` (a literal `true` only for a current grant), and listens to `privacy.consent.changed` (domain event). Unknown purposes are `404`. The history is part of the export and is pseudonymised on erasure.

## 8. Retention

Each source may carry a `retention` rule (`days` + `prune(cutoff)`; `tableSource` builds it from `{ column, days, unit }`); `retention.sources.<name>` in config overrides the days (`null` turns a rule off). Built-in rules: finished requests are deleted after `retention.requestsDays` (default 365), ready exports past `expires_at` are deleted from the disk and marked `expired`, unconfirmed erasures past their code's life are cancelled. `node strut privacy:prune [--tenant=<uuid>…]` runs them and is scheduled daily. In a tenancy app the privacy tables are per tenant, the ORM refuses them outside a tenant, and 0.4.2 has no way to list tenants (§11), so the commands take `--tenant=<uuid>` (repeatable); without it a tenancy app gets an error naming the flag, and an app without tenancy works on everything.

## 9. The HTTP API

Routes are added with `app.addRoutes(…, { prefix: path, group: 'api' })` (path default `/api/privacy`), so they get the app's API middleware: **CSRF** for unsafe methods with a session cookie, and `throttle:api`.

| Request | Who | Answer |
|---|---|---|
| `GET {path}/requests` | the user | `200 { data: [request…] }` (theirs, newest first, at most 50) |
| `POST {path}/requests` `{ kind }` | the user | `202 { data }` |
| `GET {path}/requests/{id}` | the subject | `200 { data }` (+ `download_url` while `ready`) |
| `POST {path}/requests/{id}/confirm` `{ code? }` | the user who asked | `200 { data }` (`scheduled`) |
| `POST {path}/requests/{id}/cancel` | the subject or the user who asked | `200 { data }` |
| `GET {path}/requests/{id}/download?expires&signature` | the subject, once | the file |
| `GET {path}/consents` | the user | `200 { data: [purpose…] }` |
| `PUT {path}/consents/{purpose}` `{ granted }` | the user | `200 { data }` |
| `GET {path}/admin/requests?status=&cursor=&limit=` | `PrivacyRequest.viewAny` | `200 { data, next_cursor }` |
| `POST {path}/admin/requests` `{ kind, user_id }` | `PrivacyRequest.create(user, { kind, userId })` | `202 { data }` |
| `GET {path}/admin/requests/{id}` | `viewAny` | `200 { data }` (report included, never a link) |
| `POST {path}/admin/requests/{id}/confirm` `{ code? }` | the admin who asked | `200 { data }` |
| `POST {path}/admin/requests/{id}/cancel` | `PrivacyRequest.cancel(user, { request })` | `200 { data }` |

- **Who the user is** comes from the session only: no self-service body names a user, so user A can't ask for B's data; a request of another user, of another tenant, or that doesn't exist is the same `404 privacy_not_found`.
- **Admin authorization** is the `PrivacyRequest` policy (`app/policies/privacy-request.policy.ts`, written by the installer, denying everyone), through the framework's `PolicyRegistry`; only a literal `true` allows (ADR-0008). An admin's request still needs the confirmation and the cooling-off; the code goes to the admin.
- **Order of checks:** signed in (`401`) → rate limit for writes (`429` + `Retry-After`) → body (`415`, `413`, `422`) → policy/ownership (`404`, `403`) → state (`409`). On the admin routes the policy is asked before a request is looked up, so a non-admin can't tell existing ids from missing ones. Admin code confirmation needs an admin of the users' actor type (the code goes to their address in the users table), and confirming as an admin needs both `viewAny` and `create`.
- **Rate limits per actor** on `RateLimitStoreToken` (the `throttle` counters, shared when the app binds a shared store): `rateLimits.requests` (default 5 per hour: creating, confirming, cancelling, downloading) and `rateLimits.consents` (30 per minute). Count first, then compare.
- **Bodies:** `application/json` only, at most `maxBodyBytes` (4 KiB), strict members (`__proto__` and friends are `422`).
- **Responses:** JSON, `Cache-Control: no-store`, `nosniff`, `default-src 'none'`; RFC 9457 problems with lowercase `snake_case` codes and messages from one catalog (`src/messages.ts`, RFC-0003); never personal data, a code or a file key.

A request as the API shows it: `{ id, kind, status, requested_by: 'self' | 'admin', requested_at, confirmed_at, scheduled_for, finished_at, expires_at, downloaded_at, report, download_url? }` (times ISO 8601; the admin view adds `user: { type, id }`).

## 10. Failure scenarios

| Scenario | Behaviour |
|---|---|
| invalid `config/privacy.ts` | the boot fails naming the setting |
| `exports.disk` unknown or public | the boot fails |
| `reauth` confirmation without `PrivacyReauthToken` | the boot fails |
| tables missing (migration not run) | `503 privacy_unavailable`, logged by error name and code |
| tenancy on, but the privacy tables have no tenant column (migrated before teams, or `--no-tenancy`) | every request `503`, logged with `privacy_tables_not_tenant_scoped` (one team must never read another's requests) |
| tenancy on | `privacy:process` is not scheduled and the scheduled prune covers global sources only; the boot warns with how to schedule them per tenant, and warns when `PrivacyTenantsToken` is unbound |
| codes sent through the `log` mailer outside development | a boot warning (codes would be in the logs) |
| no notification manager | no notifications; everything else works |
| mail can't be sent (code confirmation) | the request is cancelled, `503` |
| a source throws / times out / returns non-JSON | export: `failed`, nothing stored; erasure: other sources still run, the request is `failed` with the partial report, retried |
| two workers get the same job | the conditional claim lets one run |
| the export is larger than `maxBytes` | `failed` (`export_too_large`), nothing stored |
| the stored file is gone or was tampered with | the download answers `410 privacy_export_gone`; the export is marked `expired` |
| a request without a tenant on tenant tables | `403 privacy_tenant_required` |

## 11. Framework gaps found (0.4.2)

| # | Gap | Effect on 0.1 | Proposed seam |
|---|---|---|---|
| 1 | No personal-data registry (F10) and no `personal` column flag in metadata (F2) | the registry lives in this package (`PrivacyRegistryToken`); no inventory from column markers | F10 in the framework, which this registry would read |
| 2 | No `schema.migrated` hook (F3) | no warning for new personal columns without an eraser | F3 |
| 3 | No re-authentication seam (auth keeps `passwordConfirmedAt` on its session; the `Actor` doesn't carry it) | the `reauth` mode needs the app to bind `PrivacyReauthToken`; the default is a mailed code | a `RecentAuthentication` token auth binds, or `passwordConfirmedAt` on the actor |
| 4 | One-time signed URLs are claimed in a per-process store by default (`MemoryUsedSignatureStore`) | single use is a conditional `UPDATE` on the request row (atomic across servers); the signature gives the expiry and binds the link to the request | a database-backed `UsedSignatureStore` (F18) |
| 5 | No bulk `update`/`delete` on the query builder | claims, erasure and pruning use direct statements with an explicit tenant condition (`unsafeRaw`) | bulk writes with the tenant scope |
| 6 | No way to list tenants under RLS (also activity-log gap 4) | `privacy:prune`, `privacy:process` and `privacy:audit-verify` need `--tenant` in a tenancy app | a tenant registry / iterator |
| 7 | `tenantColumn()` internal, `TenantRequiredError` duplicated (activity-log 7, 8; comments 7) | the tenant column is read from the table's schema snapshot; the error matched by name and code | export them |
| 8 | No user lookup / actor resolver | the confirmation mail reads the email column of the users table as a plain row | an `ActorResolver` token |
| 9 | The `sync` queue runs delayed jobs immediately | the erasure job checks `scheduled_for` itself; `privacy:process` catches up | `sync` honouring `delay`, or a documented contract |
| 10 | No streaming encryption | the export is built, encrypted and decrypted in memory, bounded by `exports.maxBytes` | a streaming `Encrypter` |
| 11 | The request locale isn't reachable from a route handler | English catalog with an override hook (`messages`) | `ctx.locale()` |
| 12 | No prune/retention registry (F19) | retention lives in the sources and `privacy:prune` | F19, which this package would feed |

## 12. Installer

`node strut install:privacy [--tenancy | --no-tenancy]`:

1. writes `config/privacy.ts`, `app/policies/privacy-request.policy.ts` (deny-all admin policy) and `app/providers/privacy-sources.provider.ts` (registers a `users` source: export the account, delete it last) — never overwriting yours;
2. writes the migration `create_privacy_tables` (fixed name) with `privacy_requests`, `privacy_consents` and `privacy_audit`, `{ internal: true }`, with `t.tenant('<column>')` when `config/tenancy.ts` says `enabled: true` (or `--tenancy`);
3. adds `PRIVACY_ENABLED`, `PRIVACY_EXPORT_DISK` and `PRIVACY_COOLING_OFF_HOURS` to `.env` and `.env.example`;
4. lists `PrivacyServiceProvider` and the app's `PrivacySourcesProvider` in `bootstrap/providers.ts` and `privacy` in `config/index.ts` (the devkit's `AppPatcher`);
5. prints what's left: run the migration, review the sources, set who administers requests, and that this is not legal advice.

Idempotent and order-independent. Uninstall removes the provider entries, the config-index entry and the env keys, and keeps the files and the tables (deleting consent proofs and the audit chain is a decision, never a side effect).

## 13. Connections used (integration map)

| # | Mechanism | Used for |
|---|---|---|
| 1 | Contracts | `Logger`, `Problem`, `ValidationIssue` |
| 2 | Container tokens | consumed: `PolicyRegistryToken`, `EventBusToken`, `LoggerToken`, `ClockToken`, `RateLimitStoreToken`, `StorageManagerToken`, `EncrypterToken`, `KeyringToken`, `UrlSignerToken`, `MailManagerToken`, `NotificationManagerToken`, `NotificationsConfigToken`, `QueueManagerToken`, and `PrivacyReauthToken` / `PrivacyTenantsToken` when the app binds them; provided: `PrivacyToken` (the service), `PrivacyRegistryToken` (the sources) |
| 4 | Domain events | emits `privacy.consent.changed`, `privacy.request.changed` |
| 5 | Installer | `node strut install:privacy` |
| 6 | HTTP | the JSON API (`app.addRoutes`, `api` group) |

Docs/17 needs rows for `PrivacyToken`, `PrivacyRegistryToken`, `PrivacyReauthToken`, `PrivacyTenantsToken` (bound by the app) and the two events.

## 14. Threat model

| Threat | Mitigation | Tested by |
|---|---|---|
| **User A gets B's data** (asks for an export of B, reads B's request, downloads B's file, replays A's link against B's id) | no self-service body names a user; requests are found by id **and** subject; the signature binds the link to one request; the download checks the signed-in user is the subject | `test/http.test.ts` ("isolation"), `test/download.test.ts` |
| **An admin downloads someone else's export** | downloads are for the subject only | `test/download.test.ts` |
| **Link reuse, expiry, forwarding** | 10-minute signed links; single-use claim in the database; file deleted after the download; signed-in subject required | `test/download.test.ts` |
| **Cross-tenant access** (another tenant's request, export or consent; a tenant admin erasing a global account) | ORM tenant scope + RLS on all three tables; global sources only for self-service or tenant-less requests | `test/http.test.ts` ("tenancy"), `test/rls.test.ts` (PGlite, non-owner role), `test/erasure.test.ts` |
| **Erasure without confirmation** (a forged or replayed request, a hijacked session, CSRF) | two steps; a mailed code (hashed, expiring, 5 attempts) or the app's re-auth check; cooling-off with cancellation and notification; CSRF on the `api` group | `test/erasure.test.ts` |
| **A source that throws or lies** | export fails closed; erasure reports partial results and retries; data must be plain JSON | `test/export.test.ts`, `test/erasure.test.ts` |
| **Path traversal / file swap in export storage** | keys built from the request id and random bits only; a stored key is checked against the pattern before reading; encryption bound to the request id; private disk only | `test/download.test.ts`, `test/provider.test.ts` |
| **Oversized exports** (memory, disk) | `maxBytes` measured while building; `maxRows` per table source | `test/export.test.ts` |
| **Erased data copied by side effects** (model events into an activity log) | erasure writes are direct statements (no model events) | `test/sources.test.ts` |
| **Audit trail leaks or is rewritten** | pseudonyms and counts only; keyed hash chain with unique `seq`; the head printed for out-of-band comparison (truncation from the end is otherwise invisible) | `test/audit.test.ts` |
| **A hijacked session takes all of a person's data** | exports confirmed by a mailed code (or re-auth) by default; the link only for the signed-in subject | `test/hardening.test.ts` |
| **A tenant source over a shared table** reaching every tenant | refused when it runs in a tenant | `test/hardening.test.ts` |
| **Copies outliving the erasure** (a ready export, an export finishing after it) | open exports cancelled and deleted on completion; an erased subject's export never becomes ready | `test/hardening.test.ts` |
| **Brute-forcing codes** (in parallel, or offline from the table) | atomic attempt counter; codes stored as HMACs under a key derived from `APP_KEY` | `test/hardening.test.ts`, `test/settings.test.ts` |
| **Privacy tables not per tenant** in a tenancy app | refused on use | `test/hardening.test.ts` |
| **Flooding** (requests, mails, codes) | per-actor limits (count first); one open request per kind; 5 code attempts | `test/http.test.ts` ("rate limits") |
| **Enumeration** (request ids, purposes, users through the admin API) | same 404 for missing and foreign; admin `create` asks the policy with the target user id | `test/http.test.ts` |
| **Prototype pollution / oversized bodies** | strict member lists, byte cap before parsing | `test/http.test.ts` |
| **Secrets or personal data in logs and problems** | logs carry error names, codes and ids; problems never echo values | `test/http.test.ts`, `test/export.test.ts` |
