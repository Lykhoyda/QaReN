---
"qaren": patch
---

On iOS, one view with a testID and no width or height, such as a pull-to-refresh control at rest, no longer makes React's whole read of the screen incomplete. `✓ "X" is not on screen` now passes beside such a view when the words are nowhere, instead of ending `CHECK_UNSURE`. It stays unsure when that view, or another one without a size on the screen, holds a text, a labelled icon or button, or a view QaReN cannot read, such as a web view, and when a text field without a height may hold typed text. A Tap or Fill on such a screen is no longer sent when a view raised with a `zIndex` covers its target, also when the view without a height holds the covering view. A passed Wait on such a screen is now checked for a covering view too. Android is unchanged: there such a view still leaves the check unsure.
