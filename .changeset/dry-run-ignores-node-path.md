---
"qaren": patch
---

`qaren check --dry-run` no longer starts the program that `nodePath` in the config names. It uses the Node that `QAREN_NODE` names, or `node` on `PATH`, and lists the configured Node as not checked.
