---
"qaren": patch
---

`/qaren:setup` now stops before its first step when `.qaren/plans/smoke.md` is a symbolic link or anything else that is not a regular file. It names the path and what it is, never where a link leads. Before, setup went on, so your agent could show what the linked file holds and where it is, or try to write the smoke plan there. To continue, replace the link with a regular file or remove it.
