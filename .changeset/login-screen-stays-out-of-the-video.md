---
"qaren": patch
---

The published video of a run that replayed a login never shows a frame recorded before the login ended. When the recorder wrote nothing for a while after the login, the video could open on the filled login screen. It now starts at the first frame recorded after the login, which the receipt notes as `video_late_start`, and a run without such a frame publishes no video.
