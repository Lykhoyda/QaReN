---
"qaren": patch
---

When an app shows its login screen a little after a step starts, `qaren check` now starts the saved login once and runs the step again. Before, QaReN looked for the login screen only at the start of the step, so the run failed. This covers a first Tap, Fill or quoted check, saved or not, and a login screen that opens after a Tap, on Android and iOS. When the login does not start, the receipt says that the login screen was on the screen and the saved login never began.

Two things change for existing plans:

- A step that meets the login screen after an unexpected sign-out now signs in again and can pass, and the receipt counts that recovery. Run a plan that tests signing out, or the login screen itself, without `loginMarker`.
- A saved first Fill, and a saved first Tap on iOS, now wait up to 15 seconds for their target after launch. A login screen that only flashes by no longer fails them, and a target that never appears fails after up to 15 seconds instead of about one second.
