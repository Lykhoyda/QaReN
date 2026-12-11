---
"qaren": patch
---

Stop iOS admission and cleanup's simulator stop from refusing because a process they were checking ended during the scan, such as a compiler of an iOS runner build that is running elsewhere on the host. The process identity reader now says when the process has ended, and admission treats that process as gone; any other failed read still refuses. A process that started while the process table was being read, such as a build's next compiler, is now judged by its identity instead of being refused as unproven.
