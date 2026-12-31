---
"qaren": patch
---

On iOS 27.2, `Scroll down` and `Scroll up` no longer take a second, slower screen reading only because iOS lists an empty toolbar of its own over every page with a navigation bar. On a plain list that reading ran before and after each drag and took about 11 of the step's 16 seconds in our test app. A cover that QaReN can prove takes the touches is still found and refused before the drag, and a list with another touchable view over it, such as a floating button, still gets the slower reading. When two drags change nothing on such a page, the step now also says when the list goes on in that direction: `no_visible_change_content_remains` instead of `no_visible_change`.
