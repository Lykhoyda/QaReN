---
"qaren": patch
---

On Android, when the system's own "isn't responding" dialog covers the app, `qaren check` now refuses with that dialog as the cause and says how to clear it. The receipt carries `DEVICE_UNAVAILABLE` with `subreason: not-responding-dialog`, and its detail says whether the dialog is about the app under test, System UI or another app. Before, a check that could not bring the app to the front reported `RN_ANDROID_RUNNER_DOWN`, as if QaReN's own runner had failed, or `NATIVE_CAPTURE_UNAVAILABLE` during the walk, and only said to resolve the refusal. QaReN never answers the dialog itself. On Android 14 and older, QaReN also no longer mistakes the focus Android saved at an earlier dialog of this kind for the window in front now, including when it looks for a Play Protect prompt.
