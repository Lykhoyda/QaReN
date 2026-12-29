---
"qaren": patch
---

On a busy computer, a receipt's `outcomes.left_running` no longer says `unknown` because `ps` was slow: it names what a pnpm or npm command left running, or stays away when nothing is left. When the process list cannot be read, `unknown` now gives the reason.
