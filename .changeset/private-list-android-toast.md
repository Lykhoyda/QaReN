---
"qaren": patch
---

On Android, a text from the `privateOnScreen` list that shows in a toast of the app now keeps the clip and the failing step's picture out of the pull request, whichever step was running. A toast QaReN cannot read, such as any toast on Android 10 or older, counts as a screen read that did not finish and keeps both back too. When a listed text or an unreadable toast showed before the plan began, the clip shows no recorded frame from before the app was ready, and the failing step's picture stays out of the clip and the pull request. The verdict stays the same, and projects without a list notice nothing.
