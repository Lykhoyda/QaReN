---
"qaren": patch
---

`qaren check --dry-run` no longer starts the program that `nodePath` in the config names. It uses the Node that `QAREN_NODE` names, or `node` on `PATH`. Unless `QAREN_NODE` is set, it lists the configured Node as not checked.
