// Authored "Double tap": both taps go out back to back in one runner command, which only the iOS runner can send.

export const DOUBLE_TAP_UNSUPPORTED = 'DOUBLE_TAP_UNSUPPORTED';
export const DOUBLE_TAP_UNCONFIRMED = 'DOUBLE_TAP_UNCONFIRMED';

// Fixed copy: the CLI matches it exactly and never echoes other core prose.
export const DOUBLE_TAP_ANDROID_REFUSAL = 'Double tap is available on iOS only; nothing was sent.';
// An iOS app alert's button may close its alert on the first tap, so a second tap would land on whatever
// the alert uncovered, another alert of a stack included. Fixed copy, matched exactly by the CLI.
export const DOUBLE_TAP_APP_ALERT_REFUSAL =
  "an app alert's buttons take a single press; nothing was sent.";
// A system prompt closes on the first tap, so a second one would land on the app beneath. Fixed copy, matched
// exactly by the CLI.
export const DOUBLE_TAP_SYSTEM_PROMPT_REFUSAL =
  "a system prompt's buttons take a single press; nothing was sent.";
export const DOUBLE_TAP_UNCONFIRMED_REASON =
  'the runner did not confirm both taps of the double tap; one tap may have landed';
