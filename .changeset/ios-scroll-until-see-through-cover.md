---
"qaren": patch
---

On iOS, a Scroll until step with a quoted target, such as `Scroll down until "row-80"`, no longer drags on a view that lies over the list while iOS still lists the list under it, as under a full-screen see-through `Pressable` without a testID. Such a drag could close that view, and the step could then pass on the uncovered list. Before each drag in any direction, the step now asks React which view takes the touch where the drag starts. If a view over the list does, the step waits up to 15 seconds for it to leave and then fails with `SCROLL_CONTAINER_UNREACHABLE`, which names the view by its testID or its place on the screen. Lists that scroll today keep scrolling, also with a small see-through view over their middle. Installed release builds, Android and plain `Scroll down` steps work as before. The step still drags when React does not prove that the view takes the touch, such as under a view that Reanimated styles.
