---
"qaren": patch
---

On iOS, a plan can answer the app's own single-button alert, such as a React Native error alert over a bottom sheet. `Tap "OK"` on its only button is sent after a live hit read and passes when exactly that alert closed; when the app shows the same alert twice, the Tap answers the front one and its row notes how many identical alerts remain. `Dismiss the alert` and `Accept the alert` press a lone `OK`, `Close`, `Dismiss`, `Got it`, `Done` or `Continue` button the same way; any other app alert refuses with subreason `app-alert-unanswered` before anything is tapped, and a press that did not close its alert fails with `app-alert-not-closed`. Both carry value-free facts in the receipt's `failure.app_alert`. On iOS a dialog step no longer falls back to Maestro: with no system dialog or answerable alert in front it refuses `NO_SYSTEM_DIALOG`.

A Wait for an alert's own text no longer misses when the app lists a sheet after the alert. A quoted Wait that ends while the app's own alert is still open now fails with subreason `app-alert-in-front`, as on Android. Its `failure.seen` names the alert instead of the target behind it or the last screen text, and its suggestion says the Wait can be retried once the app closes the alert. A forgotten tap on the second of two stacked alerts is reported this way.
