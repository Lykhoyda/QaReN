---
"qaren": patch
---

On Android, a quoted check, a `Wait` and `Scroll until` now read the words of a `<Text>` with a role such as `link`, `tab` or `alert` in a release build, so a list whose rows are all links can be checked by its words. Before, such a check failed with "a node with this text exists but is not counted as literal text" and the scroll did not stop at the row. The last observed text in a report now lists these words too. An `accessibilityLabel` alone, the value or placeholder of a text field that is turned off, and the name that only a screen reader says for a section of a web page still do not count as words on the screen. A saved block that stored a text now stops with `TARGET_AMBIGUOUS` when the same words are on the screen twice, once as plain text and once as a link, as it already did in a development build.
