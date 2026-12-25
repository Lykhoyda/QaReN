---
"qaren": patch
---

A check that types into two secure fields with the same label and no `testID` keeps its phrase steps, screenshots and video, and so does one that shows a typed password and hides it again. QaReN now knows such a field by its place on the screen, and stops trusting it once it moves, goes empty or shows other text. On Android, a typed password without a `testID` still withholds them after the app's own alert or `Modal` covered the form; the README names this and the other remaining cases. A `testID` on the field prevents them.
