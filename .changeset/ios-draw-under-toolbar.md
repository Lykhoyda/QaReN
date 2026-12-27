---
"qaren": patch
---

On iOS 27.2, `Draw` and `Sign` lines no longer stop with `DRAW_AREA_TOO_SMALL`, "blocked by other id=Toolbar", on a page with a navigation bar. iOS lists an empty full-screen toolbar over each such page, and QaReN took it for a cover over the drawing area. A toolbar with a button over the area is still a cover, as is every other view that counted as one before.
