---
"qaren": patch
---

Android: when the device's low-memory killer stops QaReN's runner while it starts, `qaren check` now refuses `DEVICE_UNAVAILABLE` with `subreason: device-low-memory` instead of a generic `RN_ANDROID_RUNNER_DOWN`. The detail names the device's memory and the next action says to give the emulator more memory, such as `-memory 8192`. The refusal no longer adds the host's load, which does not explain it. Any other early runner exit keeps `RN_ANDROID_RUNNER_DOWN`.
