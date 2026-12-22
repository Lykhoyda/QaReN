---
"qaren": patch
---

A process that is still shutting down when QaReN checks whether an iOS simulator is free is now treated as gone. Before, a build's short-lived compiler caught at that moment could refuse the run.
