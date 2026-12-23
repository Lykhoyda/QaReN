---
"qaren": patch
---

On Android, `qaren check` no longer refuses a device that has just booted with `device-locked` and advice to change a screen lock it does not have. Until Android's lock-screen service has started, Android reports a secure lock on every device, so QaReN now waits up to three minutes for that service before it decides. If the service still has not answered, the check ends with `DEVICE_UNAVAILABLE` and `subreason: lock-service-not-ready`, and asks you to try again. A device that really is locked is still refused with `device-locked`, about ten seconds later than before.
