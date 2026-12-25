---
"qaren": patch
---

On Android, QaReN now tells apart secure fields that have an `accessibilityLabel` but no `testID` by their place on the screen, as it already does on iOS. Steps still find a field by its `accessibilityLabel`. A check that types into such a field can withhold phrase steps, screenshots and video where it did not before, for example after the app showed the password and hid it again, or after the app's own alert or `Modal` covered the form. A `testID` of its own on each secure field prevents this. The README names every case.
