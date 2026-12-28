---
"qaren": patch
---

On iOS, a Wait by testID or an `Expect field` line now fails when the control lies under the keyboard's bottom row, the one with the globe and the microphone, as a check of its text already did. A Tap there now gets one scroll, then closes the keyboard if the button is still covered. A Fill there gets one scroll and fails if the field is still covered. Both already worked that way for a target under the keys; before, the touch could land on the keyboard's own button.
