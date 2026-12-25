---
"qaren": patch
---

On iOS, `Sign` and `Draw` no longer put strokes on the open keyboard's bottom row, the one with the globe and the microphone. When no other part of the drawing area is free, they stop with `DRAW_AREA_TOO_SMALL` and name the keyboard, also when the area lies behind one of the keyboard's own buttons. In landscape, where iOS does not say which part of the screen its keyboard covers, they refuse before the first stroke while it is open.
