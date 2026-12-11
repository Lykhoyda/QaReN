---
"qaren": patch
---

Stop iOS admission from refusing a check when a shell script runs elsewhere on the host with runner paths only in its arguments, such as a wrapper that builds the iOS runner for `generic/platform=iOS`. The shell is now classified by its script operand, read from its exact arguments; a script whose own path is a runner, such as a Maestro wrapper, still refuses.
