---
"qaren": minor
---

Add plan steps that fail or delay the app's next request (or every request) to a quoted part of its URL, such as `Fail the next POST request to "/save" with status 503` or `Delay the next request to "/save" by 4 seconds`, so a retry message or a late save can be checked on an iOS development build. The receipt names each rule by its plan line with how many requests it shaped and how shaping ended.
