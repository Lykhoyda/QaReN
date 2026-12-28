---
'qaren': patch
---

Remove the settled-retry path for a moved Fill that no iOS run can reach. An iOS Fill whose bound input moved before typing still fails once with `TARGET_MOVED_BEFORE_DISPATCH` and Wait advice, never sends again, and keeps its screenshot withholding and redaction.
