---
"qaren": patch
---

`qaren check` and `qaren prepare` now work with an iOS app that has an App Clip when `ios.build` names a workspace. Xcode builds the clip beside the app, and QaReN stopped with `BUILD_FAILED`, "expected exactly one simulator .app, found 2". It now takes the app whose bundle identifier is your `appId`. If no built app has it, or more than one does, the run still stops before install and names each app it found.
