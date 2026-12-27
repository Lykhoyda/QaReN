---
"qaren": minor
---

The pull request comment now says what the check ran on, such as ``Tested: commit `abc1234` on iOS, iPhone 17 Pro, iOS 27.1`` or `on Android, API 35 emulator`. Set `QAREN_MACHINE_NAME` to a name you choose, such as `mac-1`, and the line ends with `by mac-1`; the local report, the receipt and `run.json` carry the name too. `qaren check` and `qaren pr` refuse a malformed name, or one that is the computer's own host name or user name, with `MACHINE_NAME_INVALID` before a device is touched. Simulator names, host names and device identifiers still stay out of the comment, and runs from an earlier version still publish.
