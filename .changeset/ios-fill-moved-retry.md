---
"qaren": patch
---

On iOS, a Fill whose field moves or can no longer be matched before typing starts, such as a later field in a keyboard-aware form, now fails at once with `TARGET_MOVED_BEFORE_DISPATCH`, reports that nothing was typed, and is not sent again. Earlier versions could type it again without proving it was the same field. If a form scrolls or re-lays out as the keyboard opens, wait for the field to settle before the Fill, for example with a Wait step for that field. Android is unchanged.
