---
"qaren": patch
---

When a check stops, its next action now names the step to take in four more cases:

- A `CHECK_UNSURE` check says which other text may replace it, one that proves the same thing, and otherwise says to keep the line and re-run.
- A Tap that only closes the keyboard says to delete the line, or to replace it with a Tap on plain text when the next step needs the keyboard closed.
- A drawing area blocked by the keyboard says to close the keyboard first.
- A config key this version does not read says to update QaReN if a newer version reads it, and that `qaren update --check` looks for one.

When one of the first three happens inside the saved login block, the next action says so. A refused tap also shows its error code once instead of twice.
