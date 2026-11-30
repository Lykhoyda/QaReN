---
'qaren': patch
---

Name an Android Back that left the app: when a planned `Go back` lost its dispatch context and the device's home activity is in front with the app's process still running, the step fails as `back-left-app` with a fixed next action instead of `ACTION_OUTCOME_UNCERTAIN`. Any other window in front keeps the uncertain step and adds a closed front word (`system-dialog`, `other-app` or `launcher`).
