---
"qaren": patch
---

On iOS, `✓ "X" is not on screen` now passes above a bottom tab bar when the words are nowhere, for example on a screen pushed over another one. The names and badges of the tabs are animated texts that QaReN cannot read as plain, so beside a hidden view each of them left the check `CHECK_UNSURE`. The app now compares the quoted words with all text of the tab, or of any other control, and sends back only whether they are in it. The check stays unsure when a tab's name or badge may hold the words, also split over its texts or in other letter case. Android is unchanged.
