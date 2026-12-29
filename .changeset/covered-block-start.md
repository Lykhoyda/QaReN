---
"qaren": patch
---

A plan whose `starts on:` screen is covered by a system dialog, such as a permission question or a link question that an earlier run left open, now refuses with that dialog's own words and says to answer or close it on the device. Before, `BLOCK_START_MISSING` said that the start was not on screen and suggested a missing plan step. The code and exit code 4 stay; `failure.subreason` is `system-dialog-in-front`. QaReN still presses no button of that dialog.
