---
"qaren": patch
---

On Android, a Tap that closes a full-screen sheet no longer sometimes stops the check with `ACTION_OUTCOME_UNCERTAIN` although the sheet closed. Android can list the closing sheet's window without its contents for a moment, and the runner now waits up to 2 seconds for the app's window to be listed again. It still stops when the app does not come back or another app is in front.
