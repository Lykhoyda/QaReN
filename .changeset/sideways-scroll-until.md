---
"qaren": minor
---

Plans can reach content in a list that scrolls sideways, such as a row of chips or a carousel, with `Scroll right until "<target>"` or `Swipe left until "<target>"` (and the `left`/`right` mirror forms). QaReN drags only the list that holds the target, keeps the drag on that list's row and away from the side screen edges, places the target inside the list so the next step can tap it, and after at most six drags fails with a `TARGET_NOT_FOUND:` reason saying whether the list moved. A sideways step without an until target is refused when the plan is read. On Android, a target that is off screen while two or more sideways lists are on screen fails before any drag, because the Android native capture holds only what is on screen, even when React knows the target's ID.
