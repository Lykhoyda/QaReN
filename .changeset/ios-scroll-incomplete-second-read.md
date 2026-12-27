---
"qaren": patch
---

A `Scroll down` or `Scroll up` on iOS or Android no longer ends the run with `NATIVE_SNAPSHOT_INCOMPLETE` when something covers the middle of the list and QaReN cannot finish its second, slower reading of the screen, for example over a long PDF. That reading only tells QaReN what the cover is. Without it, QaReN now reads the screen once more in the ordinary way, scrolls and lets the result decide. The same now holds for a Tap or Fill whose target only React knows about: on iOS it fails with `TARGET_NOT_FOUND` and says that the reading was incomplete, and on Android it scrolls once to look for the target. After such a reading the run's video and later screenshots stay withheld, because QaReN cannot tell whether private text was on screen.
