---
"qaren": patch
---

A first Android check on a source or Linux build no longer spends the attach deadline building QaReN's own runner: the runner is built before the app is attached, under its own bound, and a failed or overlong build refuses with `ANDROID_RUNNER_BUILD_FAILED` or `ANDROID_RUNNER_BUILD_TIMEOUT` and a next step.
