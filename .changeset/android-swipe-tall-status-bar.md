---
"qaren": patch
---

On Android devices whose status bar is taller than 48 dp, such as some with a camera cutout, a step that scrolls before it taps no longer ends with `TARGET_MOVED_BEFORE_DISPATCH: front blocked`: the scroll now stays below the status bar.
