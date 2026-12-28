---
"qaren": patch
---

`qaren pr` and `qaren publish` no longer fail when another Git command adds or removes a worktree in the same repository at that moment, for example a second `qaren pr` run. Git then stops with an error about a path in `.git/worktrees`, such as `failed to read .git/worktrees/<name>/commondir` or `Invalid path`; QaReN now waits briefly and runs the command again, for about six seconds in total. If a stopped command left a worktree half added, `qaren pr` says how to clear it instead of pointing at `origin`.
