---
"qaren": patch
---

On Android, `Scroll down until "<words>"` could press a button of the app's own open alert: the drag started and ended on that button. The step now sends no drag while such an alert is in front and fails with `app-alert-in-front`; the alert stays open. If the area the drag would use lies inside the alert and can scroll, it is still scrolled. A run that ended with `SCROLL_NAVIGATED` (exit 4) for this reason now fails the step (exit 1). A step that passed only because the drag answered or closed the alert now fails too: answer the alert in a step before it. A saved step whose testID is gone is now walked again in front of an alert, because nothing was sent; it passes when its words are on screen. A plain `Scroll down` or `Scroll up` now fails the same way when its drag would lie in an area of the alert that holds a button and cannot scroll, also where that drag would have missed the button.
