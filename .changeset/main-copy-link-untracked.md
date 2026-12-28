---
"qaren": patch
---

`qaren check` uses a `.qaren/actions` link to the main copy only when Git does not track the link. With a tracked link the check still runs, but replays and saves no blocks, and its `SAVED_BLOCKS_NOT_USED` hint says so. Keep the link you make for a linked worktree out of commits.
