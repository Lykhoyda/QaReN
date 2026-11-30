---
"qaren": patch
---

A cover that arrives after a planned Tap on a decline control (`Not now`, `Skip`, `Close` and the like) is recovered by the ordinary interruption rules again, when that Tap's own read-back was a complete capture with no decline control and no trace of the tapped label left. `logs/core.log` says for each such Tap whether it armed protection (`decline-press`). Before, the previous-plan-press veto kept such a cover on screen and the next step failed.
