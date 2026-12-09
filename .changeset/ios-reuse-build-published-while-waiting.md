---
"qaren": patch
---

An iOS check that waited for memory or for another worktree's native build now reuses the build that worktree published for the same native fingerprint, instead of compiling the same dev client a second time.
