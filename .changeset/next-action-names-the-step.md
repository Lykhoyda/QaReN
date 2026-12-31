---
"qaren": patch
---

When a check stops, its next action now names the step to take in five more cases:

- A `CHECK_UNSURE` check says which other text may replace it, one that proves the same thing, and otherwise says to keep the line and re-run. With something in front of the app, it says how to clear it.
- When QaReN closed the keyboard before a Tap that then did nothing, it says to delete a line that only closes the keyboard, or to replace it with a Tap on plain text when the next step needs the keyboard closed.
- When a scroll view took the touch only to close the keyboard, it says to add a Tap on plain text before the line.
- A drawing area blocked by the keyboard says to close the keyboard first. On iOS, in an installed app and in a saved login block, where the line `Hide the keyboard` does not run, it says to move the line before the step that opens the keyboard, or to add a Tap on a control that closes it, or on plain text if a tap there closes it in the app. The advice for `Hide the keyboard` in an iOS plan names the same Tap.
- A config key this version does not read says to update QaReN if a newer version reads it, and that `qaren update --check` looks for one.

When one of the first four happens inside the saved login block, the next action says so. A refused tap also shows its error code once instead of twice.
