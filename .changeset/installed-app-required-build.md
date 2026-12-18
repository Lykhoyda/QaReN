---
"qaren": minor
---

A plan for `qaren check --installed-app` can name the release it must test with `requires app version "7.42.0" build "1234"` before the first step; version or build may stand alone. When the installed app has another version or build, QaReN refuses the run with `INSTALLED_APP_VERSION_MISMATCH`, names both, and does so before it starts or stops the app or builds its iPhone runner. The line is refused where it would not be checked: outside `## QA`, after a step, or without `--installed-app`. It cannot see an over-the-air JavaScript update, which keeps the app's version and build.
