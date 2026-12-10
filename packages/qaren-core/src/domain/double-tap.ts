// Authored "Double tap": both taps go out back to back in one runner command, which only the iOS runner can send.

export const DOUBLE_TAP_UNSUPPORTED = 'DOUBLE_TAP_UNSUPPORTED';
export const DOUBLE_TAP_UNCONFIRMED = 'DOUBLE_TAP_UNCONFIRMED';

// Fixed copy: the CLI matches it exactly and never echoes other core prose.
export const DOUBLE_TAP_ANDROID_REFUSAL = 'Double tap is available on iOS only; nothing was sent.';
export const DOUBLE_TAP_UNCONFIRMED_REASON =
  'the runner did not confirm both taps of the double tap; one tap may have landed';
