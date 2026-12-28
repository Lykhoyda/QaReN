---
"qaren": patch
---

On macOS, QaReN now treats a process that is still shutting down as gone instead of as one it cannot identify. Before, stopping QaReN's iOS runner could refuse with `RUNNER_ADOPTION_REQUIRED` when its driver was slow to shut down, and saving a block could wait for, or time out on, a lock whose owner had already ended.
