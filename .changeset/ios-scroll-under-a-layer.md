---
"qaren": patch
---

On iOS, a plain `Scroll down` or `Scroll up` whose drag only touched a see-through view over the list no longer passes as if the list had moved. If the screen changed but nothing inside the list did, the step still passes, now with the warning that nothing inside the scroll view moved. A list already at its end gets the same warning when something else on the screen changes. When the slower second reading of the screen fails, QaReN also asks React for its layout and refuses the scroll with `SCROLL_CONTAINER_UNREACHABLE` before touching a view with a testID that it can prove takes the touch. A view that starts above the list beside it, or level with it but further left, is not refused: QaReN drags once and the step passes with the warning.
