---
"qaren": patch
---

On Android, `✓ "X" is not on screen` no longer passes while a toast of the app shows `X`: text toasts on Android 11 and newer (for apps targeting API 30 or higher) count as on screen, custom-view, older-Android, API-29-targeted, queued or unread toasts end `CHECK_UNSURE`, and an Android text toast that repeats a private value withholds screenshots and video for the rest of the run.
