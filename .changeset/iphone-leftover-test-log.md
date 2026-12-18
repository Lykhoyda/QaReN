---
"qaren": patch
---

After an iPhone check is killed, `qaren cleanup <run-id>` and the next check on that iPhone now delete the test log Apple's XCTest left on the Mac, which can hold text from the app's screen. The receipt reports it as `iphone_runner_log`: `removed`, `absent`, or `unresolved` with the reason.
