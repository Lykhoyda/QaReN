---
"qaren": patch
---

When the iOS runner refuses a `Tap` before sending it, the failure of `qaren check` now names the runner's own reason, such as `LIVE_HIT_UNPROVEN: deadline` when the device was too slow or `TARGET_MOVED_BEFORE_DISPATCH` when the target moved. Before, it only said `The observation window did not provide enough evidence. The original action was never sent.`, so a slow device looked the same as a covered button. The text names only QaReN's own codes and words, never text from the app. A runtime input that only shares letters with them, such as `liveLINE9` with `deadline`, does not hide them in this sentence; an input that contains the whole word still does.
