---
"qaren": patch
---

On Android, `✓ "X" is not on screen` no longer passes while a toast of the app under test shows `X`: QaReN reads the app's active Android toast queue and toast window tokens so a text toast on Android 11 or newer counts as on screen and a custom-view, older-Android, fading or unread toast stays `CHECK_UNSURE` until it leaves.
