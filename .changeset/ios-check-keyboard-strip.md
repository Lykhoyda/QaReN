---
"qaren": patch
---

On an iPhone, a quoted check such as `✓ "Saved"` no longer passes on text hidden behind the top edge of the open keyboard, a strip about 17 points high that iOS leaves out of the keyboard frame it reports. The check now fails and says that the on-screen keyboard covers the text, as a `Wait for` the same text already did.
