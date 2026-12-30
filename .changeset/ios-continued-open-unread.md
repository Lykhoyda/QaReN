---
"qaren": patch
---

If `qaren check --continue-from` cannot read the iOS simulator’s process list while opening a session, it now reports `app_identity_unknown` and records the continuation as lost instead of saying the app stopped.
