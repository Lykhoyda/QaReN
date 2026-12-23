---
"qaren": patch
---

A quoted check on a large screen no longer fails on text that appears late, or refuses with `NATIVE_SNAPSHOT_INCOMPLETE`, because recovery's slow read of the screen used up its time. The check always reads the screen once more after recovery and decides on that read. When recovery could not read the whole screen, the failure says so.
