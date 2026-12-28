---
"qaren": patch
---

`qaren pr` started at a workspace root with `--config` naming an app below it now uses that app's saved blocks, as `qaren check` does. Before, it missed the app's committed login block, or read one of the same name at the root, and `qaren publish` put new blocks at the root instead of in the app. `qaren check` started the same way no longer fails with `CANDIDATE_DRIFTED` when it saves a block in that app. If your login block is saved only at the workspace root, move it into that app's own `.qaren/actions` folder and commit it, or `qaren pr` stops with "the login block did not pass".
