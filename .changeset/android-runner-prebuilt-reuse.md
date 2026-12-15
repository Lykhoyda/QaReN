---
"qaren": patch
---

Android: a released QaReN runtime now carries its runner's two APKs, verified against the runtime manifest before every install. A missing or changed APK refuses `DEVICE_UNAVAILABLE` with `subreason: runner-artifact-unavailable`, and nothing is installed or rebuilt. Source builds keep building the runner locally. After a passing check, a phone keeps the stopped runner pair for the next run. A failed, cancelled or partial run removes it as before. `qaren cleanup --remove-runner --device <serial>` removes the pair under the device lease and USB claim.
