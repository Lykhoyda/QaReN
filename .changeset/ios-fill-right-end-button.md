---
"qaren": patch
---

On iOS, a Fill no longer presses a button that lies over the right end of its field, such as a show-password or clear button. To replace the text a field held, QaReN used to tap 4 points inside the field's right edge first, even when the field was empty, and whatever lay there took that tap. It now deletes the old text with keys alone, on both sides of the caret, so the tap that gives the field the focus is the only touch.
