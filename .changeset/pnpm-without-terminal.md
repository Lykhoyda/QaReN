---
"qaren": patch
---

`qaren check` accepts apps on pnpm 11.27.1 and later and 12.6.0 and later when it starts without a terminal, such as in CI or an agent's shell. QaReN starts pnpm on a private terminal, so that the commands pnpm runs stay in the process group QaReN ends. It now also ends what an install script leaves in that group, and names in the receipt what it cannot end, such as `pnpm -r` workers of pnpm 12 before 12.7.0. pnpm 8 with a `.npmrc` warning no longer fails the `pnpm-source` check.
