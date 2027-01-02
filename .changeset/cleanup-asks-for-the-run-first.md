---
"qaren": patch
---

`qaren cleanup <run-id>` now leaves a run alone for as long as the run's own qaren process is alive, whatever the run holds. It freed the USB phone claim and the emulator farm lease of a `qaren prepare` that was still working, and deleted the simulator that run had created. A run that had just started could also lose its build lock from its record when cleanup ran at that moment. When cleanup cannot tell whether the process is alive, it now leaves the whole run alone too. Its next step names the process and says to wait for the run or end it, instead of telling you to resolve the resources by hand; it asks you to check the process before a `kill`, and repeats `--remove-app` when you had confirmed that.

A run whose own process `ps` cannot read now refuses with `OWNERSHIP_UNPROVEN` before it saves a record that cleanup could take for an ended run's. `qaren check`, `qaren pr` and `qaren cleanup --remove-runner` refuse before they claim the device.
