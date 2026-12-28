---
"qaren": patch
---

A password the app put in a secure field itself no longer reaches Jev, a report or published media when a later screen shows it as plain text. QaReN reads only bullets from such a field, so it cannot mask the value. From the first screen that shows it, the run now sends no screen to Jev, withholds screen text, screenshots and video, and a check continued from it does the same. A step that needs a judgment then stops with `JEV_WITHHELD`; literal steps still run. The README names the cases it still cannot see, such as a value the app fills in when the form closes before the next screen read, or one as long as the typed value in a second secure field with the same `testID`, or with none when it directly replaces the first. A check that types the password itself keeps its phrase steps.
