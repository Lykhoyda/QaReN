---
"qaren": patch
---

`✓ "X" is not on screen` no longer passes while a button or other control that is spoken under another accessibility label shows the words, such as a labelled `TouchableOpacity`, when nothing on the screen is hidden. QaReN now compares the quoted words with the text of each control the phone may leave out of its list. The check ends `CHECK_UNSURE` when the control's text holds them, or holds them as whole words that differ only in letter case, accents or spaces. This also covers a control behind a see-through modal. A check on words that stay mounted in a labelled control nobody sees, such as one scrolled out of view or in a closed animated sheet, can now end `CHECK_UNSURE` too. Text in a labelled group that is not a control can still be missed.
