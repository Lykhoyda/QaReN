---
"qaren": patch
---

`qaren pr` and `qaren publish` no longer fail when another Git command is adding a worktree to the same repository at that moment, for example a second `qaren pr` run. Git then stops with `failed to read .git/worktrees/<name>/commondir`; QaReN now waits briefly and runs the command again, for about six seconds in total. If a worktree was left half added, `qaren pr` says how to clear it instead of pointing at `origin`.
