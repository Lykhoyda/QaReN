export type NativeVerifyVerdict =
  | 'exact'
  | 'mismatch'
  | 'case-normalized'
  | 'unreadable'
  | 'secure-masked'
  | 'target-lost'
  | 'ambiguous'
  | 'unavailable';

// What a fill proved: only exact verifies; masked and unavailable never promote to verified.
// The last two hold the typed text, but the app may still put its own text back.
export type FillEvidence =
  | 'exact'
  | 'masked'
  | 'unavailable'
  | 'mismatch'
  | 'case-normalized'
  | AppSilence;

export type AppSilence = 'no-answer' | 'connection-lost';

// What a failed Fill may say it knows. These sentences hold no value, so a run with a SECRET input shows them too.
export const FILL_CAUSES = {
  unchanged: 'The app did not keep the typed text: the field shows what it showed before',
  'no-answer':
    'The app did not answer after the text was set, so QaReN cannot tell whether it kept the text',
  'same-dots':
    'The password field shows the same dots as before, so QaReN cannot tell whether the app kept the new password',
  'connection-lost':
    'The connection to the app was lost after the text was set, so QaReN cannot tell whether it kept the text',
} as const;

export type FillCause = keyof typeof FILL_CAUSES;

export function fillCauseSentence(cause: unknown): string | undefined {
  return typeof cause === 'string' && Object.hasOwn(FILL_CAUSES, cause)
    ? FILL_CAUSES[cause as FillCause]
    : undefined;
}

export interface NativeVerification {
  verified: boolean;
  evidence: FillEvidence;
  native: NativeVerifyVerdict;
  nativeStable: boolean;
  observedMismatch: boolean;
  cause?: FillCause;
}

export function classifyNativeVerification(
  native: NativeVerifyVerdict,
  nativeStable: boolean,
  facts: { unchanged?: boolean; silence?: AppSilence } = {},
): NativeVerification {
  const exact = native === 'exact' && nativeStable;
  const observedMismatch = native === 'mismatch' && nativeStable;
  const cause = exact
    ? facts.silence
    : observedMismatch && facts.unchanged
      ? 'unchanged'
      : undefined;
  return {
    verified: exact && !facts.silence,
    evidence: !nativeStable
      ? 'unavailable'
      : native === 'exact'
        ? (facts.silence ?? 'exact')
        : native === 'secure-masked'
          ? 'masked'
          : native === 'mismatch'
            ? 'mismatch'
            : native === 'case-normalized'
              ? 'case-normalized'
              : 'unavailable',
    native,
    nativeStable,
    observedMismatch,
    ...(cause ? { cause } : {}),
  };
}
