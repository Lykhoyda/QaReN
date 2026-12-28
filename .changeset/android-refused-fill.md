---
"qaren": patch
---

On Android, a Fill now says so when the app refuses the text and puts its old one back: "The app did not keep the typed text: the field shows what it showed before". Before, it could pass as typed when the app was slow, set the text a second time, or fail with a message about QaReN's own typing. QaReN now asks the app for one answer before it reads the field for the last time, and waits up to 10 seconds for it, also across one broken connection. An app that gives no answer, or whose connection stays away, now fails the step when the field reads as the typed text, because the app may still take it back. A masked or unreadable field keeps its `UNVERIFIED_FILL` row.

A new password with as many dots as the old one now fails after one attempt, and the message says that nobody can tell whether the app kept it. It failed before too, but only after QaReN had typed it again key by key. A run with secret inputs shows these messages as well; they never hold the typed text.
