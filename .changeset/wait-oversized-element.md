---
"qaren": patch
---

A `Wait for "<testID>"` (and a starts on: line or saved-block replay) now passes when the element is taller or wider than its visible area and its shown part fills at least half of that area, such as a card at the largest text size whose top is on screen. When less of it shows, the failure says the element is taller than its visible area and how much of it is in view.
