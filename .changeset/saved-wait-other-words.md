---
"qaren": patch
---

A replayed saved block no longer passes a `Wait for "…"` or a `Scroll down until "…"` when the element it saved now shows other words. A line that quotes words is judged by those words, as in a normal walk, also in a saved login block. One iOS case stays as it was: when the saved testID is the quote plus `-pressable`, such as `Save-pressable` for `Wait for "Save"`, the line still passes on other words; `Wait until "Save" is visible` checks the words. The same words under a renamed testID now pass at once, without a second search. A saved line whose text was changed or translated on purpose fails: update the line, or quote the testID there. In a saved login block, a field's label no longer matches once the field holds a value, so quote the field's testID. In an installed app, a saved line whose words or field only React names fails on replay, as it does in a normal walk there.
