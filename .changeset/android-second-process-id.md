---
"qaren": patch
---

A healthy Android app is no longer refused because a process it has just started carries its name for a moment, so that `adb shell pidof` lists two ids. This covers a check continued with `--continue-from`, an `--installed-app` check, `Hide the keyboard` and a restart of QaReN's own runner. QaReN looks again a second later, leaves out ids that have ended and children of the app, and then only asks whether the app's process is still listed. A restarted app is still refused. When QaReN cannot tell which process runs the kept app before a continued walk, the check now refuses with `CONTINUATION_UNPROVEN` (`app_identity_unknown`) and names what it could not read, instead of `CORE_REFUSED` with `UNEXPECTED_ERROR` or a claim that another process runs the app. On Android this includes the read while the session opens, after which QaReN used to say that the app was not running. A kept app that has ended before that walk is now named `app_not_running`.
