---
"qaren": patch
---

Keep video, screenshots and failure screen text under `video: non-strict` when a Fill with a declared `(test-pii)` runtime input types into a field QaReN cannot read back. Such a Fill no longer promotes its input to SECRET or latches a protected `concealed-fill` cause for the rest of the run; a secure field, including a hidden one the app reports secure while typing, or a value that collides with a SECRET input still withholds them, and strict mode is unchanged.
