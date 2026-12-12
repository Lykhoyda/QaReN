---
"qaren": patch
---

Fix `Scroll … until` on iOS refusing `SCROLL_BAND_TOO_SMALL` with a 0 px band, and sending no drag, when the list's frame ended a rounding error past an empty toolbar layer the same size as the list.
