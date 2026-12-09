---
"qaren": patch
---

A Wait step now honors a time limit written at the end of its line, such as `Wait for "Welcome" to appear within 8 s`: the step fails once that time has passed instead of after the default 15 s, and a saved block keeps the limit. The limit can only shorten the default (15 s for a quoted target, 65 s for a described one). A longer time, a time below 1 s, or a limit written another way, such as `in 8s` or `(timeout 8s)`, now refuses the plan at that line instead of being read as part of the target and ignored.
