---
"qaren": patch
---

QaReN now counts a `zIndex` without its fraction when it checks what covers a target, as React Native's current renderer does. A view at 1.2 listed after a target at 1.9 covers that target, so QaReN no longer presses it. This applies on iOS to a Tap just above the open keyboard and to a button found by words hidden from accessibility, and on Android to a Tap or Fill on a target described in words. A Wait or an Expect field line just above the open iOS keyboard follows the same rule, so it now fails when such a view covers its target.
