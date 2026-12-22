---
"qaren": patch
---

On a new iOS simulator's first start, `qaren check` and `qaren pr` no longer stop with `LANE_NOT_WARM` because one simulator settings command got no answer in time. QaReN now runs that command again, for about three minutes in all. If the simulator still does not answer, the run stops and the receipt names the setting that QaReN could not read or set. A `LANE_NOT_WARM` receipt now also says what to do after the cleanup command.
