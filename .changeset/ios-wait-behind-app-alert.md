---
"qaren": patch
---

On iOS, a Wait or Scroll until for a control or text behind the app's own native alert or action sheet no longer counts that target as present while the alert is on screen; a failed Wait says the target is behind the app's alert, and that the app's own alert, not a decline control, is why nothing was dismissed. Step recovery no longer taps a decline button such as Cancel inside the app's own alert or action sheet to clear the way; only a plan step answers that alert. Waits for the alert's own title or buttons, and taps on its buttons, work as before.
