# CLAUDE.md: Strutvane Privacy (`@strutvane/privacy`)

Project memory for Claude Code in this repository. Keep it short, accurate and current.

## Ecosystem memory (shared by every Strutvane repo)

@.claude/ECOSYSTEM.md

## What this repo is

GDPR tooling for a Strutvane app (catalogue item 24): personal-data **export** (Art. 15/20) and **erasure** (Art. 17) through a **source registry** where the app and other packages declare the personal data they hold, **consent records** (purposes in config, a per-user grant/withdraw history) and **retention** rules with a scheduled prune command. An **add-on**: depends only on `@strutvane/framework` (peer `^0.4.0 || ^0.5.0`, dev 0.5.8) through its public subpaths, never on another add-on (activity-log, comments… are integrated by the app declaring sources for their tables). Design: `RFC.md` (to be ported to the hub). **Not legal advice**, and the README says so.

## Status

- 0.1 in development on `feat/privacy-0.1` (version `0.0.0` + a minor changeset → `0.1.0`). Not on npm. See `NEXT.md` and `RELEASE-READINESS.md`.
- Not yet a target in strutvane-tooling's `manifest.json`: the synced files were copied verbatim from tooling `origin/main` `canonical/` (library profile).

## Code map

| Path | What |
|---|---|
| `src/settings.ts` | `config/privacy.ts` validation (unknown keys refused, null-prototype purposes) |
| `src/source.ts` | `definePrivacySource`, `PrivacyRegistry`, `PrivacyRegistryToken` (a source must say what erasure does) |
| `src/table-source.ts` | `tableSource`: ORM reads, direct `DELETE`/`UPDATE` for erasure and retention (no model events) |
| `src/builtins.ts` | the package's own sources (`privacy.consents`, `privacy.requests`) |
| `src/hooks.ts` | `privacy.collect` / `privacy.erase` hooks and the `privacy.packages` source: how another package (auth) exports and erases its rows without importing this one (#30) |
| `src/json.ts` | `toPlainData`: what a source returns, checked like input |
| `src/exporter.ts`, `src/eraser.ts` | running the sources for an export (fail closed) and an erasure (partial reported) |
| `src/files.ts` | encrypted export files on the private disk; keys of our own only |
| `src/store.ts` | `privacy_requests`, `privacy_consents`; atomic conditional transitions |
| `src/audit.ts`, `src/refs.ts` | the keyed audit chain without personal data; HMAC pseudonyms |
| `src/confirm.ts` | erasure codes (hashed, expiring), `PrivacyReauthToken`, the code mail |
| `src/service.ts` | every operation with its checks; background runs, retries, prune |
| `src/http/*` | strict body reader, handlers, RFC 9457 responses with HTML-inert JSON |
| `src/commands.ts` | `privacy:sources`, `privacy:process`, `privacy:prune`, `privacy:audit-verify` |
| `src/cli.ts` | the `strutvane.commands` module: the same commands, each booting the app, so `node strut` finds them (A-14) |
| `src/provider.ts` | routes (`api` group), jobs on the framework queue, bindings, schedule |
| `src/installer.ts`, `src/install/*` | `node strut install:privacy`; `install/tenancy.ts` reads `config/tenancy.ts` (quoted keys or not) and refuses a migration that disagrees (A-15/A-16; moves to framework#151) |

## Commands

- `npm run ci`: Biome → tsc → Vitest with coverage (90/90/85/90) → tsdown. No Docker: SQLite (`node:sqlite`) and PGlite run in process; migrations replay through the framework's real sandbox.

## Gotchas

- Time columns are `requested_at`, `finished_at`… (epoch ms): `created_at` / `deleted_at` would switch on the ORM's timestamp and soft-delete handling.
- State changes go through `PrivacyStore.transition` (a conditional `UPDATE`), never `save()`: claims must be atomic, and ORM saves would put the code hash into model events.
- The `sync` queue runs delayed jobs at once: jobs check `scheduled_for` themselves and `privacy:process` catches up. Never run an erasure before it is due.
- In a tenancy app the commands need `--tenant` (the framework, 0.4.2 to 0.5.8, can't list tenants) and are not scheduled automatically.
- Python edits on Windows write CRLF: run `biome check --write` after scripted edits.

## Boundaries (non-negotiable)

- Add-ons never import each other: integration with activity-log, comments and others happens through sources the app registers on `PrivacyRegistryToken`, or through the `privacy.collect` / `privacy.erase` hooks the package handles itself (it can't reach the token without importing us).
- An export only ever holds the subject's own data; a download is for the subject only, once, through a short-lived signed link.
- Erasure is irreversible: confirmation (mailed code or the app's re-authentication check) and a cooling-off period come first; the audit chain never holds personal data.
- Never log database error messages or source data (they can quote personal data): names and codes only.
