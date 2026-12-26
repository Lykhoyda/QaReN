---
"qaren": minor
---

Set `privateOnScreen` in `.qaren/config.yaml`, together with `video: strict`, to keep a real person's name out of pull requests. List up to 50 texts under `texts`. When one of them is on a screen QaReN reads during the clip, `qaren publish` posts the report without the clip and says why. The failing step's picture also stays out when a listed text was seen anywhere in the run. The texts are masked in the report, the comment, QaReN's logs and the questions sent to Jev, and the verdict stays the same. A screen read that does not finish keeps the clip back too. A name that shows only between two reads can still be in the clip; the README lists what stays unprotected and what the list costs. A list without `video: strict`, or a QaReN core too old to know the list, is refused before any device work. Projects without a list notice nothing. Upgrade every machine that runs QaReN before adding the key; older versions refuse it.
