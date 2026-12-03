---
'qaren': patch
---

On Android, when Google Play Protect asks to send an app for a security check while QaReN installs its device runner, QaReN now answers "Don't send" itself and goes on, instead of waiting until the attach deadline refuses `CDP_NOT_CONNECTED`. It presses only a proven "Don't send" control of the Play Store's prompt, once per prompt window and for at most four prompt windows per device in a run, and never a send control or a setting. A prompt it cannot answer while it holds the install stops that install at once and refuses `DEVICE_UNAVAILABLE` with `subreason: play-protect-prompt`; one that holds no install is left as before.
