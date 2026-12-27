---
"qaren": patch
---

The report of a `qaren check` now says the same about the video as its receipt. A kept video is named with its file and, when it must stay on your computer, why; before, the report could say "Video withheld" beside a kept file. A check that recorded nothing, such as one with `--installed-app` or without `--record`, says so instead of naming a privacy reason. When the app restarted, crashed or its process could not be read, the report names that event and its plan line, also after a refused walk; before, it said nothing or gave another reason. The receipt's `video_next_step` no longer advises `--record` to a check that had it: after a crash it points to the app's crash log, and after a restart by the plan it says to record a plan that does not restart the app.
