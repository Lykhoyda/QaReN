---
"qaren": patch
---

On Android, `qaren check` and `qaren pr` now look whether the device already uses the Metro port before they install dependencies and build. If it does, the run stops at once with `DEVICE_BUSY` and `subreason: metro-port`, names what uses the port, for example Android's own Bluetooth process on port 8872 of an API 36 emulator image, and names a free port to set as `metroPort` when one of the next five ports is free. Before, the run built and installed the app first, then ended with `DEVICE_UNAVAILABLE` and advice to retry that could not help. A port that is taken while the app builds gets the same cause and next step.
