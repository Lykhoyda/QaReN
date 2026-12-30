---
"qaren": patch
---

`qaren status` now says whether a run still holds the iOS simulator it borrowed while the run is being prepared and after it failed, not only once it is ready: `outcomes.device_lease_held` is `pass` or `fail`, for the simulator in `device.ios_udid`. Whatever finds a run that was cut off can tell from this whether its simulator may be shut down. The result and the exit code of `qaren status` stay the same.
