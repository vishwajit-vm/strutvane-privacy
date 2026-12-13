# CLAUDE.md: Strutvane Privacy (`@strutvane/privacy`)

Project memory for Claude Code in this repository. Keep it short, accurate and current.

## Ecosystem memory (shared by every Strutvane repo)

@.claude/ECOSYSTEM.md

## What this repo is

GDPR tooling for a Strutvane app (catalogue item 24): personal-data **export** (Art. 15/20) and **erasure** (Art. 17) through a **source registry** where the app and other packages declare the personal data they hold, **consent records** (purposes in config, a per-user grant/withdraw history) and **retention** rules with a scheduled prune command. An **add-on**: depends only on `@strutvane/framework` (peer + dev, `^0.4.0`) through its public subpaths, never on another add-on (activity-log, comments… are integrated by the app declaring sources for their tables). Design: `RFC.md` (to be ported to the hub). **Not legal advice**, and the README says so.

## Status

- 0.1 in development on `feat/privacy-0.1` (version `0.0.0` + a minor changeset → `0.1.0`). Not on npm. See `NEXT.md` and `RELEASE-READINESS.md`.
- Not yet a target in strutvane-tooling's `manifest.json`: the synced files were copied verbatim from tooling `origin/main` `canonical/` (library profile).

## Commands

- `npm run ci`: Biome → tsc → Vitest with coverage (90/90/85/90) → tsdown. No Docker: SQLite (`node:sqlite`) and PGlite run in process; migrations replay through the framework's real sandbox.

## Boundaries (non-negotiable)

- Add-ons never import each other: integration with activity-log, comments and others happens through sources the app (or that package) registers on `PrivacyRegistryToken`.
- An export only ever holds the subject's own data; a download is for the subject only, once, through a short-lived signed link.
- Erasure is irreversible: confirmation (mailed code or the app's re-authentication check) and a cooling-off period come first; the audit chain never holds personal data.
- Never log database error messages or source data (they can quote personal data): names and codes only.
