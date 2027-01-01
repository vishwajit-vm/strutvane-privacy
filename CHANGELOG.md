# @strutvane/privacy

## 0.2.1

### Patch Changes

- 89bbf2e: Accepts @strutvane/framework 0.8: the peer range and `strutvane.compat` add `^0.8.0` (now `^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0`), so the package installs next to framework 0.8.0 and the 0.8 CLI loads it. The lower bound is unchanged.

## 0.2.0

### Minor Changes

- 6c77232: Erasure and export now reach what other packages keep about a person (#30). A new built-in source, `privacy.packages`, runs two hooks on the framework's hook registry: `privacy.collect` (a package adds its section to the export) and `privacy.erase` (a package erases its rows inside the source's transaction and reports the count; a failing handler rolls back and makes the erasure partial). Add-ons can't import this package to register sources, so this is how `@strutvane/auth` will remove a user's sessions, tokens, passkeys, recovery codes and team memberships (strutvane-auth#70). Until it does, the README lists ready-made `tableSource` declarations for auth's per-user tables.
  
  `privacy:process` and `privacy:audit-verify` without `--tenant` in a tenancy app, and a malformed `--tenant`, are now usage errors (exit code 2) with the fix, instead of "Unexpected error … report the bug".
  
  The README now explains what erasure leaves behind: `anonymise` changes only the columns in `set`, rows in other tables keep ids that point at the person unless they have a source, and pseudonymised data is still personal data.

### Patch Changes

- 9a1140c: Accepts @strutvane/framework 0.7: the peer range and `strutvane.compat` become `^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0`, so the package installs next to framework 0.7.0 and the 0.7 CLI loads it. The lower bound is unchanged.

## 0.1.2

### Patch Changes

- 77b2100: Accepts `@strutvane/framework` 0.6. The peer range and `strutvane.compat` are now `^0.4.0 || ^0.5.0 || ^0.6.0`, so the package installs next to framework 0.6 and the 0.6 CLI loads it (the CLI refuses a package whose compat range does not accept its version). No code change: framework 0.5 keeps working as before.

## 0.1.1

### Patch Changes

- 5e82194: `node strut privacy:sources`, `privacy:process`, `privacy:prune` and `privacy:audit-verify` no longer answer "Unknown command", and the scheduled `privacy:process` and `privacy:prune` now run. The CLI only finds package commands through `strutvane.commands` in package.json, which was missing. The package now ships that module; each command boots the app it runs in and shuts it down afterwards, and says how to switch privacy on when it is off. A test compares the commands with every one the README, the code and the schedule name, so they can't drift apart again.
- a4e2e76: README and TSDoc: the `reauth` confirmation example called `passwordConfirmedWithin`, a function that exists in no Strutvane package. It now shows the real API, a `PrivacyReauth` object (`recentlyAuthenticated(ctx)`) bound to `PrivacyReauthToken`, and says that the check itself is the app's own: an add-on can't read `@strutvane/auth`'s session.
- bcf0981: A confirmed export no longer stays "pending" forever in a teams app. The export and erasure jobs are now queued after the request's database transaction commits. Before, the default `sync` queue ran the job at once, in a separate tenant transaction that could not yet see the confirmed request, so the job found nothing to do and nothing was queued. Outside a transaction, jobs are queued at once, as before.
- 3d579f5: `install:privacy` now reads `config/tenancy.ts` as create-strutvane writes it for a teams app (`"enabled": true`, quoted keys), as well as plain keys, ignoring comments. Before, it wrote tables without a tenant column, and every privacy request then answered 503. When the setting can't be read as a plain `true` or `false`, the install stops and asks for `--tenancy` or `--no-tenancy` instead of guessing. Running the install again (for example with `--tenancy`) no longer keeps a migration that disagrees with the tenancy setting and reports "0 file(s) changed": it stops before changing anything and says how to fix it, including how to roll the migration back when it has already run.

## 0.1.0

### Minor Changes

- 0e59747: First release of `@strutvane/privacy`: GDPR tooling for a `@strutvane/framework` 0.4 or 0.5 app. The app and other packages declare the personal data they hold in a source registry (`definePrivacySource`, or `tableSource` for a table), never by guessing tables. Users request a copy of their data (confirmed by a mailed code or the app's re-authentication check; a queued job builds an encrypted JSON export on a private disk, downloadable once by that user through a short-lived signed link) or the erasure of their data (confirmed by a mailed code or the app's re-authentication check, then run after a cancellable cooling-off period, per source with a delete, anonymise, pseudonymise or retain strategy, and recorded in a tamper-evident audit chain that holds no personal data). Consent purposes are declared in config, with a per-user grant and withdraw history. Retention rules per source run in the scheduled `privacy:prune` command. Every route is deny by default, tenant-scoped (row-level security on PostgreSQL) and rate-limited per user; an admin side works behind the `PrivacyRequest` policy. `node strut install:privacy` writes the config, the admin policy, a sources provider, the migration, the env keys and the provider. Not legal advice.
