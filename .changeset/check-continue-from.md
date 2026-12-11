---
"qaren": minor
---

Add `qaren check --continue-from <run-id>` on iOS: the check walks on the app process an earlier check left running, without a relaunch, so state held only in memory survives across two plans. A check that cannot prove the same process refuses with `CONTINUATION_UNPROVEN` and names the reason; `--relaunch-if-unproven` launches afresh instead. Runtime inputs the earlier check typed must be exported again with the same values, or the check refuses with `CONTINUATION_INPUTS_MISSING` or `CONTINUATION_INPUTS_CHANGED`, so their values stay masked; an input the earlier check typed as secret stays secret. Other private text the earlier check saw or typed cannot be masked by value, so after such a check the continued check asks Jev nothing, withholds screenshots and screen text, masks control identifiers in its failure output and records no video; literal steps still run.
