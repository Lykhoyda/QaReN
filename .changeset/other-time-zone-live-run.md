---
"qaren": patch
---

`qaren cleanup`, and a new run on the same device, now recognise a live run also when their time zone or system language differs from the one the run started in. Before, `qaren cleanup` took it for a dead run: it could free the build locks of a run that was still working and delete the worktree of a live `qaren pr` run. A run whose computer changes its time zone in between now also cleans up normally at its end. A run recorded by 2.6.0 or older names neither its time zone nor its system language; when cleanup cannot tell its process from another program, it keeps the locks, sends no signal and says which process it is and what frees them.
