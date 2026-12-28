---
"qaren": patch
---

On an iOS simulator, a check no longer waits two minutes and blames the wrong thing when the app's process ends while QaReN connects to it. QaReN notices within seconds and starts the app again once. If that works, the report and the pull request comment say that the app ended and was started again, and the receipt names its crash report. If the app ends again, or QaReN may not restart it, the check refuses at once and names the ended app as the cause. On React Native 0.83 and later, QaReN also connects the debugger only after the app has run its bundle, because connecting earlier can crash the app.
