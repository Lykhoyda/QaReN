---
"qaren": patch
---

On a borrowed Android emulator or phone, `qaren check` and `qaren pr` now cap the NDK compile of a direct Gradle build at the build's job number (`build.jobs`, or the number QaReN picks from the machine's cores and memory). Before, Gradle's worker cap did not reach CMake and ninja, so a cold build ran up to cores + 2 compilers in each of two native builds at once (40 on an 18-core Mac). The receipt's `build_policy:gradle-assemble` says whether the cap applied, one retry without the cap covers an app whose CMake rejects it, and under 5 GiB free a module keeps your own native build folders instead of adding QaReN's. `expo run:android` stays uncapped and the receipt says so.
