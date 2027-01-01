---
"qaren": patch
---

A quoted `Wait for "…" to appear` in a plan that times out on its first try, although QaReN read its words inside a longer text, now says so and suggests quoting the whole text or, when part of it varies, using a check line (`✓`). A Wait with its own `within` limit is told only to quote the whole text. Saved logins and retried steps keep their usual message. QaReN takes no extra screenshot for this, so a short message which vanished before the Wait ended may have no picture. A Wait still passes only on a whole text.
