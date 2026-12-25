---
"qaren": patch
---

On a slow or just started Android device, `qaren check` now keeps trying for up to 60 seconds to read the app it opened, instead of giving up after 10. It brings an app that is still running behind the launcher to the front again, and it stops at once when Android's own dialog, the Play Protect prompt or another app is in front. That window is now also named when the device needs several seconds to answer. If the app's screen stays unreadable, the receipt says so with `DEVICE_UNAVAILABLE` and `subreason: app-not-ready`, how long QaReN waited and what was in front. Before, it reported `RN_ANDROID_RUNNER_DOWN`, as if QaReN's own runner had failed.
