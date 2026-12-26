---
"qaren": minor
---

On Android, a check now fails when the app crashes or restarts partway, as it already does on iOS. Before, such a check could pass on the restarted app and offer its video. The failure names `APP_PROCESS_CHANGED` at the first line where the app was no longer proven to be the same, the video is not published, and no saved block is written from that line on. When Android's process list cannot be read, the verdict stands and only the video and those blocks are withheld.
