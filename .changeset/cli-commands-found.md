---
"@strutvane/privacy": patch
---

`node strut privacy:sources`, `privacy:process`, `privacy:prune` and `privacy:audit-verify` no longer answer "Unknown command", and the scheduled `privacy:process` and `privacy:prune` now run. The CLI only finds package commands through `strutvane.commands` in package.json, which was missing. The package now ships that module; each command boots the app it runs in and shuts it down afterwards, and says how to switch privacy on when it is off. A test compares the commands with every one the README, the code and the schedule name, so they can't drift apart again.
