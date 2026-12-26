---
"qaren": patch
---

On iOS, QaReN no longer restarts an app that asks for its bundle while QaReN waits for Metro before a relaunch. Before, a Metro that took more than 5 seconds to answer could make QaReN end an app that had just started to load, which cost the run extra time or ended it with `CDP_NOT_CONNECTED`. An app that stays silent is still restarted once.
