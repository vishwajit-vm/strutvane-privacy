# @strutvane/privacy

## 0.1.1

### Patch Changes

- a4e2e76: README and TSDoc: the `reauth` confirmation example called `passwordConfirmedWithin`, a function that exists in no Strutvane package. It now shows the real API, a `PrivacyReauth` object (`recentlyAuthenticated(ctx)`) bound to `PrivacyReauthToken`, and says that the check itself is the app's own: an add-on can't read `@strutvane/auth`'s session.

## 0.1.0

### Minor Changes

- 0e59747: First release of `@strutvane/privacy`: GDPR tooling for a `@strutvane/framework` 0.4 or 0.5 app. The app and other packages declare the personal data they hold in a source registry (`definePrivacySource`, or `tableSource` for a table), never by guessing tables. Users request a copy of their data (confirmed by a mailed code or the app's re-authentication check; a queued job builds an encrypted JSON export on a private disk, downloadable once by that user through a short-lived signed link) or the erasure of their data (confirmed by a mailed code or the app's re-authentication check, then run after a cancellable cooling-off period, per source with a delete, anonymise, pseudonymise or retain strategy, and recorded in a tamper-evident audit chain that holds no personal data). Consent purposes are declared in config, with a per-user grant and withdraw history. Retention rules per source run in the scheduled `privacy:prune` command. Every route is deny by default, tenant-scoped (row-level security on PostgreSQL) and rate-limited per user; an admin side works behind the `PrivacyRequest` policy. `node strut install:privacy` writes the config, the admin policy, a sources provider, the migration, the env keys and the provider. Not legal advice.
