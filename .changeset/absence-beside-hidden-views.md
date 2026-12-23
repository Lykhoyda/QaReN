---
"qaren": patch
---

`✓ "X" is not on screen` now reaches a verdict when other screens stay mounted and hidden beneath the one in front, such as a tab screen under a pushed screen. QaReN compares the quoted words with each hidden view inside the app and gets back only whether the view carries them, does not, or cannot be read, never the view's words. A text laid out with no width or no height is compared the same way instead of cutting the read short. The check stays `CHECK_UNSURE` when a hidden view still carries the words, and now also when a hidden web view, text field that may hold typed text, or other view QaReN cannot read might, even if that view has no label; those passed before. The message says how many hidden views could not be read and names their native types.
