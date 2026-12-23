---
"qaren": patch
---

`qaren cleanup <run-id>` now frees the computer's shared native build slot after a `qaren` was killed while it was starting `expo run:android`. Before, cleanup of such a run kept the slot forever, so every other native build on that computer waited for it and then failed. A run of 2.6.0 or older that was killed at that moment still keeps the slot, because its build may still be running.
