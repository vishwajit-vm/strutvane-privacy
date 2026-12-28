---
"@strutvane/privacy": patch
---

README and TSDoc: the `reauth` confirmation example called `passwordConfirmedWithin`, a function that exists in no Strutvane package. It now shows the real API, a `PrivacyReauth` object (`recentlyAuthenticated(ctx)`) bound to `PrivacyReauthToken`, and says that the check itself is the app's own: an add-on can't read `@strutvane/auth`'s session.
