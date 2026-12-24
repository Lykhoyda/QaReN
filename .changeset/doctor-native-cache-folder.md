---
"qaren": patch
---

`qaren doctor` now checks the folder for reusable iOS builds (`QAREN_NATIVE_CACHE_ROOT`, or the default one) and, when QaReN cannot use it, names the folder and the command that repairs it. An iOS `qaren check`, `qaren pr` or `qaren prepare` now stops on such a folder before it installs packages or starts a simulator, and says which mode the folder has and needs. Before, doctor passed and the check stopped only after that work, with a cleanup command as the only next step.
