---
"qaren": patch
---

On iOS 27.2, `Scroll down until` and the other Scroll until steps no longer stop with `SCROLL_BAND_TOO_SMALL`, "the 0px band cannot host a 48px drag", on a list that runs under a native tab bar. iOS wraps that bar in a full-screen view, and QaReN took the view for a cover over the whole list. It now scrolls in the part of the list above the bar. Anything else that the same full-screen view holds over the list, such as a native accessory docked on the tab bar, still stops the step. As on other iOS lists, a dialog, a sheet or a dimmed background over the list may not stop the step yet: a drag can land on it, and can close a background that closes on a press.
