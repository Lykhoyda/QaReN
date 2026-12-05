---
"qaren": patch
---

A pixel-eligible Tap takes one full screen read around its comparison screenshot, where it took two: the screenshot now follows the read that found the target, and the read after it still checks the target's frame and scale and carries the press. When that read shows that the target moved or that private content appeared, the screenshot has already been taken; it is discarded and gives no pixel proof. On iOS, a presence read for a check or an unquoted target asks the runner for its health once, not twice; the calibration analyzer now expects one readiness probe per capture and rejects timing logs recorded before this change.
