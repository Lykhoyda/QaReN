---
"qaren": patch
---

A `qaren` that is killed with `SIGKILL` right after it starts an ssh tunnel, its own adb server or a screen recorder no longer leaves that process running with nothing in the run record to name it. Before, a tunnel or adb server left this way kept its port, and `qaren cleanup` reported the run as cleaned without ending it. The process now starts its work only after `run.json` names it. A `qaren` killed before that leaves nothing, and one killed later leaves what `qaren cleanup <run-id>` ends.

`qaren cleanup` also finishes for an Android recorder that never ran: when the device itself reports that there is no recording, the recorder is released instead of staying unresolved.
