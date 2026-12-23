---
"qaren": patch
---

When a run replays a login before its first plan step passes, the published video never shows a frame recorded before that login ended. When the recorder wrote nothing for a while after the login, the video could open on the filled login screen. It now starts at the first frame recorded after the login, which the receipt notes as `video_late_start`, and a run without such a frame publishes no video.
