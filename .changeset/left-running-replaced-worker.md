---
"qaren": patch
---

On Linux, `outcomes.left_running` in a `qaren prewarm` or `qaren check` receipt no longer leaves out a worker that still runs while one of its threads replaces it, or after its first thread has ended. Before, such a worker could be missing, or the receipt could look as if nothing was left. Locks and device leases are decided as before.
