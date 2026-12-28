---
"qaren": patch
---

`Sign` and `Draw` now draw on a pad whose own full-size child is a control, such as a pressable wrapper around the canvas, and no longer refuse as ambiguous when the pad's prompt only looks like a button because it shares that wrapper's label. A `DRAW_AREA_TOO_SMALL` refusal now names what blocks the area: its kind, testID, frame and why.
