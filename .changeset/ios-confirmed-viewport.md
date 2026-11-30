---
'qaren': patch
---

Speed up unscoped iOS captures by reusing the fetched tree when it confirms the viewport from a single live window frame read. Keep the existing capture path when no window frame is available or the tree does not confirm it.
