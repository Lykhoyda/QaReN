---
"qaren": patch
---

On iOS and Android, a Scroll until step that describes its target, such as `Scroll down until the end of the form`, now says why it stops with `VISIBILITY_UNSURE`. Before, it only said that visibility stayed uncertain within the re-ask budget. Now it says one of three things: the target was not found but QaReN could not judge every part of the screen, no matching text could be proven to be a heading, or QaReN could not tell whether the target is on screen. The receipt's next action names the way round: put the target's testID or exact text in quotes, such as `Scroll down until "Save"`. When the step stops, what it sends and how far it scrolls stay the same.
