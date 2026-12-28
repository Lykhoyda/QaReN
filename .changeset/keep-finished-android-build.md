---
"qaren": patch
---

On a borrowed Android emulator or phone, `qaren check` now stores the finished APK before it touches the device, as it already does on iOS. A failed install, port mapping, Metro start or launch no longer costs a second prebuild and Gradle build: the next run reuses the stored APK. A device that stays out of `adb devices` for 30 seconds after a failed install is now refused as `DEVICE_UNAVAILABLE` with `subreason: device-gone` instead of an install failure after 180 seconds. An APK the package manager rejects as a file is removed from the cache, so the next run builds again, and the failure text says that a build is stored only when it is. `qaren pr` gets the same device refusal, but still keeps no build after the run.
