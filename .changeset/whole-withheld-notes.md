---
"qaren": patch
---

In a run's saved `logs/core.log`, the line that says why screenshots or video were withheld now always stays whole. Before, a line of the screen reader could land inside it, so the log was harder to read and a tool that looks for these lines could miss one.
