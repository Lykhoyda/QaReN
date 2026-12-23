---
"qaren": patch
---

On iOS, a Wait by testID or an `Expect field` line now fails when the control lies under the keyboard's bottom row, the one with the globe and the microphone, as a check of its text already did. A Tap or Fill there now clears the keyboard the way it does for a target under the keys; before, the touch could land on the keyboard's own button.
