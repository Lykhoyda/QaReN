---
"qaren": patch
---

QaReN now reads an app's Git state only from a checkout: a main copy, a linked worktree or a submodule. An app folder that is itself a bare repository is refused with `CANDIDATE_GIT_UNAVAILABLE` before the device lease and the run folder are created, and `qaren doctor` shows it as not a Git checkout.
