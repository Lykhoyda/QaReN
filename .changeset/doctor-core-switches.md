---
"qaren": patch
---

`qaren doctor` now warns about seven more leftover `RN_*` switches that the screen layer still reads from the shell and that can change a run: `RN_ANDROID_RUNNER`, `RN_AUTO_RELAUNCH_ON_DETACH`, `RN_CDP_DISCOVERY_PORTS`, `RN_FAST_RUNNER_TEST_FAULT`, `RN_IOS_FOREIGN_GUARD`, `RN_QUIESCENCE_BYPASS` and `RN_SELF_HEAL`. The documented settings `RN_KEYBOARD_GUARD`, `RN_SETTLE`, `RN_RUNNER_BUILD` and `RN_FAST_RUNNER_READY_TIMEOUT_MS` do not warn. Three switches that nothing documented or set are no longer read: `RN_PICKER_PROBE_BUDGET_MS`, `RN_PREFERRED_PLATFORM` and `RN_FORCE_NETWORK_HOOK`. The warning about a competing Android UI driver no longer advises setting `RN_ANDROID_RUNNER=0`, which only refuses the run. Unused code leaves the package with this release: fifteen screen-layer source files that no entry loaded, fifteen unused exports, the Rust plan engine that no command called, and the `QAREN_METRO_PORT` variable that nothing read.
