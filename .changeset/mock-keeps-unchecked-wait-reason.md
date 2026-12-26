---
"qaren": patch
---

When a check started with `--mock-scenario` marks a passed iOS Wait as `unchecked`, `logs/core-diagnostics.jsonl` now says which reading failed and how long it took. Before, a mocked check without runtime inputs wrote that only to `logs/core.log`, whose text it withholds.
