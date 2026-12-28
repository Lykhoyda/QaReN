---
"qaren": patch
---

On iOS, a literal `✓ "text"` check no longer misses some texts drawn cut off with an ellipsis, most often full-width lines. QaReN threw the whole reading away when macOS placed the edge of one line slightly outside the picture it read.
