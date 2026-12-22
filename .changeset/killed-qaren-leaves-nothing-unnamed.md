---
"qaren": patch
---

A `qaren` that is ended with `SIGKILL`, for example by the system when memory runs out, no longer leaves a Metro that no run record names. Metro now starts only after its process group is saved, so `qaren cleanup <run-id>` can always end it. A running `pnpm install` now ends together with `qaren`, also in `qaren prewarm`. Before, an install script could go on, and so could pnpm 12.5 to 12.7 itself. A process that an install moved to a group of its own is still left running.
