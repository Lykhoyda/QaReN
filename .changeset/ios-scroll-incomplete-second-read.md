---
"qaren": patch
---

A `Scroll down` or `Scroll up` on iOS no longer ends the run with `NATIVE_SNAPSHOT_INCOMPLETE` when something covers the middle of the list and QaReN cannot finish its second, slower reading of the screen, for example over a long PDF. That reading only tells QaReN what the cover is. Without it, QaReN now scrolls and lets the result decide, as it already did after a late reading. When the slow reading took so long that the first one is out of date, QaReN reads the screen once more before it scrolls. A Tap or Fill whose target only React knows about now fails with `TARGET_NOT_FOUND` and says that the reading was incomplete, instead of ending the run. After such a reading the run's video and later screenshots stay withheld, because QaReN cannot tell whether private text was on screen.
