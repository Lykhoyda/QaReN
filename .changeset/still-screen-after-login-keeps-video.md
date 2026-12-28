---
"qaren": patch
---

A run that replays a login and then checks a still screen now publishes a short video instead of none. The recorder writes a frame only when the screen changes, so such a run can have one late frame after the login, or none. A plan with one quick line could also lose its video. A clip after a login is now held to at least one second. When no frame was recorded between the login and the last line, the clip is one second of the first plan line's own screenshot taken after it. A frame from before the login ended is still never shown.

When there is still no video, the receipt, `pr.json` and the pull request comment give the new reason `no-frame-after-login` and say to add a step that changes the screen. Before, they gave `trim-failed` and said to check ffmpeg, or `no-window` when the plan was very quick. When the privacy verdict would keep such a video local, the receipt names that cause first.
