---
"qaren": patch
---

`qaren pr` replays and saves blocks only in the `.qaren/actions` folder of its own worktree. A pull request that commits this folder, or a folder above it, as a link is refused before the build: with `CORE_REFUSED` when a login block is configured, otherwise with `CANDIDATE_PATH_INVALID` if the link leads out of the worktree. Make it a plain folder to run the pull request. A main-copy link you make for a linked worktree keeps working with `qaren check`.
