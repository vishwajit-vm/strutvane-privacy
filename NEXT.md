# NEXT: `feat/privacy-0.1`

Branch: `feat/privacy-0.1` (from `origin/main`, which held only README and LICENSE). No PR, no merge, no release yet.

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` (c7c8497) `canonical/` (library profile), package.json, lockfile, changeset, CHANGELOG, CLAUDE.md, RELEASE-READINESS.md.
- RFC.md: design, framework gaps (§11), threat model (§14).
- Source: settings, source registry and `tableSource`, exporter, eraser, encrypted export files, store with atomic transitions, keyed audit chain, confirmation codes and the re-auth seam, consent, retention, the self-service and admin API, commands, provider, installer.
- Tests (SQLite + PGlite with RLS as a non-owner role, attack-style suites, fuzzed parsers, type tests), README.
- Security review (security-reviewer agent) on d909302: 0 critical, 1 high, 5 medium, 10 low, 6 info. All fixed with regression tests (`test/hardening.test.ts`) in d2fa8a3, 59defd1 and 9849438; two re-reviews closed every item, the last ones being documented residuals (a `code`-confirmed export's download relies on the session, `reauth` is stronger; audit-chain truncation from the end needs the printed head kept elsewhere; custom sources must honour `ctx.maxBytes` and scope themselves).

## Results (agent-reported, not yet re-run by the coordinator)
- `npm run ci` 3x green at d909302 (115 tests) before the review, and after `npm ci` 3x green at 9849438: 136 tests, coverage statements 95.43, branches 88.62, functions 97.6, lines 97.02.
- `check-code-rules`, `check-deps`, `check-package` pass locally; `npm audit --omit=dev`: 0 vulnerabilities.

## Next
- Coordinator: re-run the gate 3x, open a PR when the lead wants it.

## How to verify
- `npm ci` then `npm run ci` (3x green before any PR).

## Not done / follow-ups
- No MySQL / server-Postgres runs (no Docker used).
- Add a `strutvane-privacy` target to strutvane-tooling `manifest.json`.
- Port RFC.md to the hub; add docs/17 rows (`PrivacyToken`, `PrivacyRegistryToken`, `PrivacyReauthToken`, `PrivacyTenantsToken`, `privacy.request.changed`, `privacy.consent.changed`).
- UI (settings pages, admin page, cookie banner), files in exports, an inventory from column markers (framework F2/F10), crypto-shredding.
