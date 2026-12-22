---
"qaren": patch
---

On an iOS simulator, `qaren check` now keeps your app in front from launch to the first plan line. Before, QaReN's own runner screen covered the app for a few seconds, and the app went to the background and came back. When the app is not running, too little of the start time is left, or the quicker start is not ready, QaReN starts its runner the way it did before.
