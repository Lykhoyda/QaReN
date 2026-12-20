---
"qaren": minor
---

Run Android checks on x86_64 Linux. A source build of QaReN now installs on Linux with glibc 2.35 or newer: `scripts/install-qaren-from-source.sh` and the plugin installer pick the `linux-x64-gnu` row and refuse arm64 Linux, musl, older glibc, root, and a release without a Linux build by name, pointing to the source install from the `develop` branch. `qaren check --platform ios` on Linux refuses with `PLATFORM_UNSUPPORTED` (exit 4) before any lease, and `qaren doctor` adds `kvm`, `java` and `lsof` rows on Linux. The docs carry a copyable GitHub Actions workflow for hosted Ubuntu runners.
