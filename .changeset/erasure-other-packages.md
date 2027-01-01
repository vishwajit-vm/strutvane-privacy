---
"@strutvane/privacy": minor
---

Erasure and export now reach what other packages keep about a person (#30). A new built-in source, `privacy.packages`, runs two hooks on the framework's hook registry: `privacy.collect` (a package adds its section to the export) and `privacy.erase` (a package erases its rows inside the source's transaction and reports the count; a failing handler rolls back and makes the erasure partial). Add-ons can't import this package to register sources, so this is how `@strutvane/auth` will remove a user's sessions, tokens, passkeys, recovery codes and team memberships (strutvane-auth#70). Until it does, the README lists ready-made `tableSource` declarations for auth's per-user tables.

`privacy:process` and `privacy:audit-verify` without `--tenant` in a tenancy app, and a malformed `--tenant`, are now usage errors (exit code 2) with the fix, instead of "Unexpected error … report the bug".

The README now explains what erasure leaves behind: `anonymise` changes only the columns in `set`, rows in other tables keep ids that point at the person unless they have a source, and pseudonymised data is still personal data.
