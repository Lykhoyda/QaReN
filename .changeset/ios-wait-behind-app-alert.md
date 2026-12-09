---
"qaren": patch
---

On iOS, a Wait for a control or text behind the app's own native alert or action sheet no longer passes while that alert is on screen; the failure says the target is behind the app's alert. Waits for the alert's own title or buttons, and taps on its buttons, work as before.
