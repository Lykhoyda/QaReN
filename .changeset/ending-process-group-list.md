---
"qaren": patch
---

On Linux, `qaren prewarm`, `qaren check` and `qaren cleanup` no longer say `process-group inventory is unknown`, and no longer keep a lock or a device lease, because an unrelated program on the computer was just ending. When the process list cannot be read, they still say so and keep what they hold.
