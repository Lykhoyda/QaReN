---
"qaren": patch
---

After an iPhone check is killed, `qaren cleanup <run-id>` now deletes the test log Apple's XCTest left on the Mac, which can hold text from the app's screen. The next check on that iPhone is still refused until then and names that command. The receipt reports the log as `iphone_runner_log`: `removed`, `absent`, or `unresolved` with the reason.
