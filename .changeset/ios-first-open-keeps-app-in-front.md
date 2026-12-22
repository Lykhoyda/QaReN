---
"qaren": patch
---

On an iOS simulator, `qaren check` now keeps your app in front from launch to the first plan line. Before, QaReN's own runner screen covered the app for a few seconds, and the app went to the background and came back. When QaReN does not find the app running, too little of the start time is left, or the quicker start is not ready, QaReN starts its runner the way it did before.

A recorded check or pull request run whose first screen stays still keeps its trimmed clip. The simulator records only screen changes, so the recording can end before the first plan line. The clip then shows the last recorded frame, and the receipt says so in `video_held_frame`. A recording that ends later holds its last frame until the last plan line. The exception is a run that replays a login first and then stays still: it has no clip, because the last frame can still show the login screen, and the receipt says so in `video_frame_not_held`.
