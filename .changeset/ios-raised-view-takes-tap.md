---
"qaren": patch
---

On iOS, a Tap, and the tap a Fill makes on its field, is no longer sent when a view raised with a `zIndex` covers the middle of the target. The step scrolls the target clear once where it can, or fails and names the covering view. Before, the covering view got the tap: a Tap could pass although its button was never pressed, and a Fill could press the cover and type nothing. This applies to development builds, to targets found by testID or by their words, and also when the covering view has no testID. A Tap or Fill on a screen with a raised view now takes about a tenth of a second longer, or about 0.6 s when the raised view over the target has no testID. A cover that no `zIndex` raises, or that is hidden from accessibility, can still take the tap. A passed iOS Wait no longer gets the `COVER_NOT_PROVEN` hint for content that a parent with `overflow: 'hidden'` cuts off.
