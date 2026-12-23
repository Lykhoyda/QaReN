# Compatibility check for the Expo dev-client fixture

Runs from a fresh install. The last label is below the first screen, so the
scroll must work before the last check can pass.

## QA

### Tap, type and scroll

1. Wait for "Compat home" to appear
2. Tap "Count tap"
✓ "Taps: 1"
3. Type "Ada" into "name-field"
✓ "Hello Ada"
4. Scroll down
✓ "End of list"
