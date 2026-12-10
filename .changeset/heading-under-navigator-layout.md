---
"qaren": patch
---

Recognize a heading on a screen whose navigator passes a `layout` render function, such as a React Navigation stack wrapping its screens in a provider. The text capture now treats `layout` as an animation only when it is a Reanimated layout animation (a builder, a keyframe or a worklet), so text under an ordinary `layout` prop keeps its typography and can qualify as a heading.
