---
"qaren": patch
---

Cleaning up after an Android check no longer makes the adb server stop when the app reconnects to Metro at that moment, which left the emulator or phone reserved for the finished run.
