---
"qaren": patch
---

Install the Android runner apps as `dev.lykhoyda.qaren.androidrunner` (QaReN Android Runner) and `dev.lykhoyda.qaren.androidrunner.test` (QaReN Android Runner Tests). Before installing them, a run stops, uninstalls and proves absent the previous runner pair, and teardown and `qaren cleanup <run-id>` retire it too. When the previous pair cannot be proven gone, the run refuses `DEVICE_UNAVAILABLE` with `subreason: runner-migration-blocked` before installing or starting the new runner.
