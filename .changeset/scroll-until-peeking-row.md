---
"qaren": patch
---

`Scroll down until` no longer refuses with a 0 px `SCROLL_BAND_TOO_SMALL` band when the last scroll view on screen is a nested row peeking out under a floating tab bar, as on a rich-content tab inside native tabs. When that view's visible part cannot take a drag, the drag goes to the nearest list holding it that can, then to the latest other list that can; with none, the refusal stands as before.
