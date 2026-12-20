---
"qaren": minor
---

`qaren pr <number|url> --commit <sha>` tests only that commit. When the pull request's head is another one, it refuses with `PR_HEAD_MOVED` (exit 4) before it fetches or runs anything of it. Without the option nothing changes.
