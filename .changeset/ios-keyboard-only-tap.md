---
"qaren": patch
---

An iOS Tap no longer passes when its touch only closed the keyboard. In a React Native scroll view that uses the first touch to close the keyboard, QaReN now closes the keyboard first and presses once. The report, the live progress and `ledger.first_touch_taken` in the receipt say so. If the keyboard does not close, the Tap fails with `press-retry-keyboard-closed`. Where QaReN cannot read the scroll view's setting, such as in an installed release build, a Tap that only closed the keyboard passes as `UNVERIFIED_PRESS`. A line that taps a button in such a scroll view only to close the keyboard now fails and says to delete it; a Tap on plain text, such as a heading, still closes the keyboard and passes. Android is unchanged.
