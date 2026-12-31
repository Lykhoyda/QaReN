---
"qaren": patch
---

`qaren check` on an iOS simulator no longer runs `adb`. Before, it asked `adb` for the installed apps each time it attached to the app, on a computer with the Android tools. That could start an `adb` server nobody asked for, read the app list of an attached Android phone and delay the start by up to three seconds. When `simctl` failed for a moment and that phone had the same app, the check could also stop with `CDP_NOT_CONNECTED` instead of trying again. On Android, QaReN now asks for that list only when the device name in Metro does not tell the platform.
