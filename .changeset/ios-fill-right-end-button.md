---
"qaren": patch
---

On iOS, a Fill no longer presses a button that lies over the right end of its field, such as a show-password or clear button. To replace the text a field held, QaReN used to tap 4 points inside the field's right edge first, even when the field was empty, and whatever lay there took that tap. It now taps the field itself three times, which selects the line, and then deletes. In a field with several lines, old text below the line in its middle can still remain, as before; when that makes the step fail, the step now says so.
