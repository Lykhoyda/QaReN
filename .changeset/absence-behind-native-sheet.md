---
"qaren": patch
---

On an iOS simulator with a development build, `✓ "X" is not on screen` can now pass when the words are nowhere while a part-height native sheet is open over a page that has a view with a testID and no width or height. To decide this the app answers, for every view in sight, whether it holds the quoted words, without sending any words. When the check stays unsure there, the message names the view without a size. The README lists the cases where the check can still pass for words that are there, such as a word iOS draws itself or words split over a text and a placeholder.
