---
"qaren": minor
---

`qaren pr <number|url> --commit <sha>` tests only that commit. When GitHub already names another head, it refuses with `PR_HEAD_MOVED` (exit 4) before it fetches anything. A push right after that lookup can still be fetched, but ends in `PR_WORKTREE_FAILED` before it is checked out. Without the option nothing changes.
