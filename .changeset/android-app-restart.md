---
"qaren": minor
---

On Android, a check now fails when the app crashes or restarts partway, as it already does on iOS. Before, such a check could pass on the restarted app and offer its video. The failure names `APP_PROCESS_CHANGED` at the first line where the app was no longer proven to be the same, the video is not published, and no saved block is written from that line on. When Android's process list cannot be read, the verdict stands and only the video and those blocks are withheld.

A plan that restarts the app on purpose says so with the new Android-only line `Wait for the app to restart`, directly after the step that does it. The line passes once the old process ended, one new process runs and the app shows its screen again. QaReN does not open the app itself there, so on Expo SDK 56 a development build that stops in the dev launcher fails the line; an installed release build comes back. A check with `--continue-from` or `--mock-scenario` refuses the line before device work, because it must stay on one app process. With `--relaunch-if-unproven`, a check that continues from a run QaReN cannot read launches the app afresh and accepts the line.
