---
"qaren": patch
---

A `qaren` command that has printed its JSON receipt now ends with that receipt's exit code even when stderr is a closed pipe or a log on a full disk. Before, printing the summary there failed and the command ended with exit code 101, so a script could read a passing receipt beside a failing exit. `qaren update` keeps its own exit code in the same case.
