---
"qaren": patch
---

`qaren doctor --device emulator-NNNN` now checks that Android emulator instead of refusing the serial: the `android-target` row passes only when the adb server lists it as ready and it has finished booting, the same emulator `check --device` would admit.
