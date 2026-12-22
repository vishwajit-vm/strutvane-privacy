# NEXT: `feat/privacy-0.1`

## 2026-12-23: brought up to `@strutvane/framework` 0.5.8

Worked on `feat/privacy-0.1-fw058` (from `feat/privacy-0.1` c0e7891), pushed back to `feat/privacy-0.1`.

- **Framework:** dev dependency `0.4.2` → `0.5.8`; peer, `strutvane.framework` and `strutvane.compat` `^0.4.0` → `^0.4.0 || ^0.5.0` (no source change, so 0.4 still works as before). The lockfile resolves only from `registry.npmjs.org`. `npm audit --omit=dev --audit-level=high`: 0 vulnerabilities.
- **What broke:** nothing in types, lint or behaviour. One gate run failed on a timeout: the PGlite RLS test took 31.7 s against the 30 s suite default on a loaded laptop (CPU at 100%, other agents' gates). The RLS suite now has a 120 s timeout with a comment saying why (load, not a slow path).
- **Framework gaps (RFC §11) re-checked on 0.5.8:** none closed, so no swap. `tenantColumn()` is still internal; `@strutvane/framework` and `/database` still export two different `TenantRequiredError` classes (gap 7: `isTenantRequired` stays); no tenant iterator (gap 6), no database `UsedSignatureStore` (gap 4), no bulk writes (gap 5), no `ctx.locale()` (gap 11), no actor resolver (gap 8), no re-auth seam (gap 3).
- **New in 0.5 that this package could use later (not a like-for-like swap, so not done):** the screen registry (RFC-0016, `ScreenRegistryToken`) for an admin page without UI code; `node strut install:privacy` now works through the framework (0.5.0), as the README already says.
- **Tooling:** every synced file is byte-identical to tooling `origin/main` (c7c8497) `canonical/`. tooling `manifest.json` still has **no `privacy` target** (not edited here). `CHANGELOG.md` exists; the pending first-release changeset is kept (wording now says 0.4 or 0.5).
- **Gate** (`npm ci`, then `npm run ci` 3× in a row): first attempt: run 1 green, run 2 red (the RLS timeout above). After the fix, from a fresh `npm ci`, 3 runs in a row green (02:38, 02:42, 02:46 IST, each exit 0): 12 files, 136 tests passed, coverage 95.43 / 88.62 / 97.6 / 97.02 (stmts / branches / funcs / lines), build OK. Logs: `packages/_work/_test-logs/privacy-058-r2-gate{1,2,3}.log`.
- **Next:** the lead accepts RFC-0023 (hub#49) and sets up the npm trusted publisher; add a `privacy` target to tooling `manifest.json`; then merge the PR (never `changeset version` or `RELEASE_ENABLED` before that).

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
