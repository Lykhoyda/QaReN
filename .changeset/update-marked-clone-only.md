---
"qaren": patch
---

`qaren update` now pulls and builds only in a clone where QaReN's source installer has run. In any other folder it compares the installed version with the latest release and lists the update steps. If you keep a checkout beside a release install, run `git pull` and `bash scripts/install-qaren-from-source.sh` there once.
