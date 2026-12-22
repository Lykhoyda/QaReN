---
"qaren": patch
---

`/qaren:setup` now stops before it runs `qaren doctor` when `.qaren/config.yaml` is a symbolic link or anything else that is not a regular file. It names the path and what it is, never where a link leads. Before, setup and `doctor` read the linked file, and values from outside the app could appear in the conversation. To continue, replace the link with a regular file.
