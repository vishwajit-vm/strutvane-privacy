---
"@strutvane/privacy": patch
---

A confirmed export no longer stays "pending" forever in a teams app. The export and erasure jobs are now queued after the request's database transaction commits. Before, the default `sync` queue ran the job at once, in a separate tenant transaction that could not yet see the confirmed request, so the job found nothing to do and nothing was queued. Outside a transaction, jobs are queued at once, as before.
