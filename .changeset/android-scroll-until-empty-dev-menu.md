---
"qaren": patch
---

On Android, Scroll until no longer stops with `SCROLL_BAND_TOO_SMALL`, "the 0px band cannot host a 48px drag", in an Expo development build when nothing covers the list. Expo keeps an empty, full-screen dev-menu layer in the app's window, and Android lists it after the app as soon as the first row of a full-screen list starts to leave through the top edge. QaReN took that layer for a view over the list. It now ignores the layer while it is empty, for Scroll until in every direction. A real view over the list still takes its room.
