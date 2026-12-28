---
"qaren": patch
---

On Android, `✓ "X" is not on screen` now checks the app's active toasts instead of passing while a toast shows `X`: text toasts on Android 11 and newer (for apps targeting API 30 or higher) count as on screen, custom-view, older-Android, API-29-targeted, queued or unread toasts end `CHECK_UNSURE`, and after a saved sign-in a toast read by that check keeps the recording unpublished in `video: strict` when it repeats any value typed there (or withholds media in the default mode when it repeats a secret such as a password).
