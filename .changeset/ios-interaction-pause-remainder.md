---
"qaren": patch
---

The iOS runner waits only what is left of its quiet window before a gesture. It used to sleep a fixed 200 ms after any snapshot and a fixed 250 ms after activating the app, whatever time had already passed. It now counts each window from the moment it began and waits for the one that ends last, so a gesture that arrives after the window has passed is not delayed. No window is longer than before. The change reaches users with the next released runner build.
