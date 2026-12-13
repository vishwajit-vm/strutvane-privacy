# NEXT: `feat/privacy-0.1`

Branch: `feat/privacy-0.1` (from `origin/main`, which held only README and LICENSE). No PR, no merge, no release yet.

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` (c7c8497) `canonical/` (library profile), package.json, lockfile, changeset, CHANGELOG, CLAUDE.md, RELEASE-READINESS.md.
- RFC.md: design, framework gaps (§11), threat model (§14).
- Source: settings, source registry and `tableSource`, exporter, eraser, encrypted export files, store with atomic transitions, keyed audit chain, confirmation codes and the re-auth seam, consent, retention, the self-service and admin API, commands, provider, installer.
- Tests (SQLite + PGlite with RLS as a non-owner role, attack-style suites, fuzzed parsers, type tests), README.

## Next
- Gate 3x, security review, fixes, gate 3x.

## How to verify
- `npm ci` then `npm run ci` (3x green before any PR).

## Not done / follow-ups
- No MySQL / server-Postgres runs (no Docker used).
- Add a `strutvane-privacy` target to strutvane-tooling `manifest.json`.
- Port RFC.md to the hub; add docs/17 rows (`PrivacyToken`, `PrivacyRegistryToken`, `PrivacyReauthToken`, `PrivacyTenantsToken`, `privacy.request.changed`, `privacy.consent.changed`).
- UI (settings pages, admin page, cookie banner), files in exports, an inventory from column markers (framework F2/F10), crypto-shredding.
