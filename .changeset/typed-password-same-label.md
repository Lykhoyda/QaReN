---
"qaren": patch
---

A check that types into two secure fields with the same label and no `testID` keeps its phrase steps, screenshots and video. QaReN now knows such a field by its place on the screen, and stops trusting it once it moves, goes empty again, shows other text, or stands on a screen with fewer secure fields than the check typed into. When the check types into a field again after it had read back whole, only the newest value still counts, and the next screen must show it whole. A typed password without a `testID` still withholds them in some cases, such as after the app showed the password and hid it again, or, on Android, after the app's own alert or `Modal` covered the form. The README names them. A `testID` on the field prevents them.
