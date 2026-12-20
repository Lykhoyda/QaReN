---
"qaren": minor
---

`qaren check --continue-from <run-id>` now works on Android. A check on an Android device records the app process it walked on, and the next check walks on that same process without installing or relaunching the app, so its in-memory state and one-time screens carry over. The continued check proves the process (id, start time, boot and installed APK) before it changes the device, brings the app forward without loading a new bundle, and refuses with `CONTINUATION_UNPROVEN` (`app_reloaded`) when the app reloads its JavaScript anyway. It follows the iOS rules: exit 4 when the process is not proven unless `--relaunch-if-unproven`, runtime inputs exported again with the same values, and no model and no pictures after the first check saw private text. In such a check, a runner message without a typed code, and the Android runner's start output, are now withheld on iOS and Android.
