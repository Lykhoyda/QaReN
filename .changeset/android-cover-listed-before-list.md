---
"qaren": patch
---

Apart from the known limits below, Scroll until on Android no longer drags on a view that lies over a list, and neither Scroll until nor a quoted Wait or check passes for a row under it. This now also holds for a cover that Android lists before the list, for a list raised with `elevation` under a cover, and for release builds and apps without Expo's dev menu.

Android's snapshot does not always say whether such a view lies over the list or under it. When a view holds two or more words of the list, the runner now takes one picture and tells which of the words the screen shows. The picture stays in the runner's memory. Scroll until waits up to 15 seconds for a cover to leave and then refuses. A quoted Wait or check reads again until its own time is over and then fails. Both messages name the view. The first Android run after the update rebuilds an older runner.

A plan that passed before can fail now when the row it names is under a view that hides it. A step on such a screen can take up to 15 seconds longer to refuse.

QaReN takes no picture in a run with runtime inputs under strict media rules, which includes every installed-app run that logs in, after a secure field or an input value was on screen, or after an incomplete screen read. It then judges the list from the snapshot as before and writes `cover-unjudged` with the reason to `logs/core.log`.

Known limits: a cover made of cards whose edges cross every word of the list is still missed. With a cover whose own header lies over no whole word of the list, Scroll until can drag on that header up to six times before it fails. Scroll until still drags on a cover with a vertical list of its own whose content reaches that list's lower edge, because only that brings an option of a picker or sheet that is not on the screen yet; a short list stretched to fill its frame counts too, since QaReN cannot tell it from a long one. If the plan names a row of the page behind such a cover instead, and that row is out of view, the step does not wait for the cover to leave: up to six drags scroll the cover's list or land on the cover, and the step fails without naming it. An option can stay out of reach when the page holds the same text, so name such an option by its `testID`. The README lists the others.
