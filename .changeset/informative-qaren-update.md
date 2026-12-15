---
"qaren": minor
---

`qaren update` now says what it did: the version and commit before and after, the pulled commits, timed preflight, pull, build, verify, install and link phases, the verified tarball's bytes, SHA-256 and archive entries, and whether `qaren` on PATH runs the new build. It skips the rebuild when the checkout's commit is already installed (`--force` rebuilds), keeps a private redacted build log only on failure or with `--verbose`, refuses a checkout with local changes, a detached HEAD, no upstream or a diverged branch with the cause and next step, and adds `--check` (report only), `--link` and `--json` (`qaren/update/1`). Outside a source checkout it compares the binary with the latest GitHub release, lists its notes and says how to update each install. `ensure-qaren.sh --install` now reports its download, verification and install on stderr, with stdout still only the binary path.
