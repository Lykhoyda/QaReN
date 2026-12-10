---
"qaren": minor
---

Add `qaren check --continue-from <run-id>` on iOS: the check walks on the app process an earlier check left running, without a relaunch, so state held only in memory survives across two plans. A check that cannot prove the same process refuses with `CONTINUATION_UNPROVEN` and names the reason; `--relaunch-if-unproven` launches afresh instead. Runtime inputs the earlier check typed must be exported again, or the check refuses with `CONTINUATION_INPUTS_MISSING`, so their values stay masked.
