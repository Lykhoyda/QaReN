---
"qaren": patch
---

On a busy Mac, QaReN no longer fails to identify its own running process because one of the system tools it uses ended early. That could refuse an Android run with `ANDROID_RUNNER_APK_LOCK_UNPROVEN` and send you looking for a stuck process that did not exist. An Android run now also reads its own identity up to three times before it refuses, and the refusal names the step that failed.
