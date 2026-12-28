---
"qaren": patch
---

On iOS 27.2, `Draw` and `Sign` lines in an iOS development build no longer stop with `DRAW_AREA_TOO_SMALL`, "blocked by other id=Toolbar", on a page with a navigation bar. iOS lists an empty full-screen toolbar over each such page, and QaReN took it for a cover. It now asks React what is drawn over the area. Strokes stay clear of every view React draws there that takes touches, even one without a testID, and a refusal names that view. An installed release build still refuses on these pages, because React's layout cannot be read there; the refusal now says so.
