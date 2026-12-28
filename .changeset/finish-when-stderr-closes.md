---
"qaren": patch
---

A `qaren` command now does its work and prints its receipt even when stderr is a closed pipe or a log on a full disk. Before, a notice printed along the way, such as the one for a config that declares no `video` policy, ended the command there with exit code 101 and no receipt.
