---
"qaren": patch
---

On iOS, a QA Fill into a field the app marks as a one-time code now delivers the value at most once on the focused typing routes. If typing leaves an unexpected value, QaReN reports it instead of retyping or setting the value through the change handler. When the field refuses before any text is typed, the change handler still sets the value once. Fields without the marker keep their existing retry and change-handler behavior.
