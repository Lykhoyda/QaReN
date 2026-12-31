---
"qaren": patch
---

`qaren check` on an iOS simulator no longer asks `adb` which apps an attached Android device has. That could start an `adb` server nobody asked for, delay the start by up to three seconds, or stop the check with `CDP_NOT_CONNECTED` when that device had the same app. On Android, QaReN now asks only when the device name in Metro does not tell the platform.
