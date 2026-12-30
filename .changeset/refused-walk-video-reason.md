---
"qaren": patch
---

A recorded walk that was refused after the app opened now says that the refusal is why there is no video, and no longer advises another run to get one. Before, the receipt, `report.md` and the pull request comment said that no admitted app frame was recorded. The receipt's `videoReason` is then `walk-refused`. A pull request run that crashes with a password field on screen now gives the crash as the reason in all of them, instead of the crash in one and the password field in the others; if its inputs kept it from recording, all of them name the inputs. A failed first attempt to copy an Android recording is named as that (`copy-failed`), a cancelled check says when its recording can still be on the device, and a run cancelled while its video was made names the cancellation instead of a missing ffmpeg.
