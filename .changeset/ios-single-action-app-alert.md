---
"qaren": patch
---

On iOS, a quoted Wait that ends while the app's own alert is still open now fails with subreason `app-alert-in-front`, as on Android. Its `failure.seen` names the alert instead of the target behind it or the last screen text, and its suggestion says the Wait can be retried once the app closes the alert. A forgotten tap on the second of two stacked alerts is reported this way.
