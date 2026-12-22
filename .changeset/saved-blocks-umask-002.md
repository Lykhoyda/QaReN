---
"qaren": patch
---

Saved blocks now work on Linux when QaReN is built from source with umask 002, a common default: `qaren check` saves passing blocks and replays them instead of refusing every one. If QaReN's file helper is still writable by group or others, the reason in `blocks_not_saved` says so and prints the `chmod` command that fixes it.
