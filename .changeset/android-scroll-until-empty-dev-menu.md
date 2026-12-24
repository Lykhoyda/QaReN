---
"qaren": patch
---

On Android, Scroll until no longer stops with `SCROLL_BAND_TOO_SMALL`, "the 0px band cannot host a 48px drag", in an Expo development build when nothing covers the list. Expo keeps an empty, full-screen dev-menu layer in the app's window, and Android lists it after the app as soon as the first row of a full-screen list starts to leave through the top edge. QaReN took that layer for a view over the list. It now ignores the layer while it is empty, for Scroll until in every direction. A real view over the list still takes its room.

To tell a cover from a screen's own background, the Android runner now sends the order in which Android draws the views. The first Android run after the update rebuilds an older runner. While QaReN ignores Expo's layer, a view that Android lists before the list counts as a cover unless Android draws it first.

Known limits: a list raised with `elevation` under a cover without `elevation` looks uncovered, so Scroll until can drag over that cover or find a row under it. With React Native's old renderer, a `zIndex` that reorders three or more siblings can hide a cover too. In an app that wraps Expo's container in one of its own, Scroll until can still stop as before. An installed release build has no such layer, so nothing is ignored there. On a screen without a React surface beside Expo's layer, an app's full-screen overlay of exactly the layer's shape looks the same, and QaReN ignores that overlay.
