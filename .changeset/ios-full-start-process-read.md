---
"qaren": patch
---

When a new `qaren check` session cannot read the iOS simulator's process list, QaReN still starts the runner in full and launches the app. `core.log` now reports `app-processes-unread` instead of `app-not-running` in that case.
