---
"qaren": patch
---

On Android, `Scroll … until` no longer ends with `SCROLL_BAND_TOO_SMALL` when the last list only peeks out at the bottom edge of the screen: it scrolls the list that holds it. `Sign` and `Draw on` now keep their strokes below the status bar, so the bar no longer stops them with `TARGET_MOVED_BEFORE_DISPATCH` when the drawing area reaches under it.
