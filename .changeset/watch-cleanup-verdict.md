---
"qaren": patch
---

`qaren watch` no longer ends its verdict line with "cleanup clean" when cleanup failed. The end event and the viewer now share one list of cleanup step names, which gains the four that teardown reports and the list lacked: `android_runner_packages`, `usb_device_claim`, `build_slot` and `deps_cache`. A held step keeps the word `held` in the `--json` snapshot. The verdict also reads as unclean whenever the run's own Cleanup stage failed, so a step name the list does not know cannot produce a clean verdict.
