---
"qaren": patch
---

`qaren status` now says whether a run still holds the iOS simulator it borrowed while the run is being prepared and after it failed, not only once it is ready: `outcomes.device_lease_held` is `pass` or `fail`, for the simulator in `device.ios_udid`. Whatever finds a run that was cut off can tell from this whether its simulator may be shut down. In these two cases the result and the exit code stay the same. The lease counts only for that simulator, and it is read after every other check, so a lease that is lost meanwhile is not reported as held.
