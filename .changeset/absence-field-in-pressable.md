---
"qaren": patch
---

On an iOS simulator with a development build, `✓ "X" is not on screen` can now pass beside an empty text field inside a `Pressable` or another accessible view. It stays unsure when the field holds typed text or its placeholder or label holds the quoted words, which also now holds on a first screen with nothing hidden beneath. To decide this the app answers for such a field with one of three codes, never its words. The README lists the cases where the check can still pass for words that are there, such as words above a part-height sheet.
