---
"qaren": patch
---

Refresh eligible native text leaves during Android QA reads and reject delayed snapshots that would replace newer action references. When a presence read can't confirm a refreshed leaf, Check reads again within the existing settle budget instead of acting on that read.
