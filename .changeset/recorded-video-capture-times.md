---
"qaren": patch
---

Keep every frame of an iOS recording at its capture time. The simulator recorder's decode timestamps could push later frames of `media/video.mp4` seconds earlier, so `media/video-published.mp4` started after the first plan step instead of on its opening screen, and its end could move past the last row.
