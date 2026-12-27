---
"qaren": patch
---

On iOS, a Scroll until step with a quoted target, such as `Scroll down until "row-80"`, no longer drags on a dialog, a sheet or a dimmed background that lies over the list. Such a drag could close a background that closes on a press, and the step could then pass on the uncovered list; otherwise it ended with a message that the target did not come into view. The step now waits up to 15 seconds for the cover to leave by itself. If it stays, the step fails with `SCROLL_CONTAINER_UNREACHABLE` and names the cover: a React Native Modal, a native sheet, or a view by its testID or its place on the screen. Close the cover in a step before the scroll. Installed release builds, Android, plain `Scroll down` steps and screens where iOS still lists another scroll view, such as a pager around the page, work as before.
