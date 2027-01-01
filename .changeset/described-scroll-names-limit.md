---
"qaren": patch
---

On iOS and Android, a Scroll until step that describes its target, such as `Scroll down until the end of the form`, now says why it stayed undecided when it stops with `VISIBILITY_UNSURE`. Before, three different cases shared one sentence about a re-ask budget. Now each has its own: the target was not found but QaReN could not judge every part of the screen, no matching text could be proven to be a heading, or QaReN could not tell whether the target is on screen. In these three cases the receipt's next action names the way round: put the target's testID or exact text in quotes, such as `Scroll down until "Save"`. Steps that run out of time and quoted targets keep their messages. When the step stops, what it sends and how far it scrolls stay the same.
