---
"qaren": patch
---

On iOS, a `Tap` on a button of an alert that the app shows twice or more at once no longer fails only because the device was slow to find the front alert's button again. QaReN now allows at least 1 second for that check instead of 0.3 seconds. It still taps only the front alert, and when it cannot prove that button it sends no tap: the iOS runner's reply names the reason, such as `deadline`, and `qaren check` reports `ACTION_OUTCOME_UNCERTAIN` with `The original action was never sent.`
