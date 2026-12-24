---
"qaren": patch
---

On Android, QaReN now asks for the current screen on every read, so it sees a changed testID at once. React Native does not tell Android when a testID changes, and QaReN could keep the old one. A quoted Tap on a covered row whose testID had just been removed stopped with `TARGET_NOT_FOUND` after the scroll, a Tap by testID could press the control that had the testID before, and a check could find a testID the app no longer had. A row that never had a testID was not affected. Each read takes longer. On an emulator, that was about 10 to 60 ms more on a screen with up to 141 elements and about 100 to 300 ms more on one with 330. A read taken while a system prompt opens now waits for the prompt instead of stopping early. When two controls without testIDs share the quoted words after the scroll, the Tap refuses `TARGET_AMBIGUOUS` and says how many there are.
