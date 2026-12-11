---
"qaren": minor
---

Add plan steps that fail or delay the app's next request (or every request) to a quoted part of its URL, such as `Fail the next POST request to "/save" with status 503` or `Delay the next request to "/save" by 4 seconds`, so a retry message or a late save can be checked on an iOS development build. A delay counts against an `XMLHttpRequest`'s own timeout, as a slow network would. The receipt names each rule by its plan line with how many requests it shaped and how shaping ended. If the app's JavaScript restarts while a `next` rule is still unspent, or the final count read leaves the rule out or gets no answer it can trust, the walk stops with `REQUEST_FAULT_COUNT_UNKNOWN` rather than guess how many requests the rule shaped. If the run could not renew its rules in the app for over 8 seconds while one could still shape a request, the walk stops with `REQUEST_FAULT_LAPSED` rather than give a verdict when a request may have gone out without its fault.
