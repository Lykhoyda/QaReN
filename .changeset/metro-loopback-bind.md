---
"qaren": patch
---

On iOS runs and on Android runs that start Metro with expo start, QaReN now asks the dev server to listen on 127.0.0.1 only and not to announce itself on the local network. If a run's Metro still listens more widely, the run continues and the receipt and report say so.
