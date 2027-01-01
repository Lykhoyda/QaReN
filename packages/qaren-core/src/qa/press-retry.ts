import {
  PRESS_RETRY_REASONS,
  type PressDisposition,
  type PressRetryReason,
} from '../domain/qa-dispatch.js';
import {
  absenceEvidence,
  literalEvidence,
  onlyKeyboardClosed,
  type LiteralVerdict,
} from './evidence.js';
import { exactIdentities, sameIdentity } from './identity.js';
import { LIVE_HIT_REFUSAL_WORDS, liveHitRefusalWord } from './live-hit.js';
import type { Item, Step, Target } from './plan.js';
import {
  elementSelector,
  oversizedView,
  prepareTarget,
  ResolutionError,
  targetEvidence,
} from './resolve.js';
import {
  appAlertInFront,
  elementFrame,
  pressChangedScreen,
  reactHolds,
  type Element,
  type Screen,
} from './screen.js';

export const PRESS_RETRY_WINDOW_MS = 4_000;
export const PRESS_RETRY_READS = 8;
export const PRESS_RETRY_POLL_MS = 500;
// From window entry: the window and its one confirming read stay inside the post-act settle budget
// (`SETTLE_DEFAULT_BUDGET_MS`, kept local so this module does not load the runner clients).
export const PRESS_RETRY_CONFIRM_LIMIT_MS = 6_000;
export const LATE_PRESS_PASS = 'The planned transition appeared after the first readback.';
export const LOGIN_BLOCK_FAILED = 'the login block did not pass: ';

const DETAILS: Record<PressRetryReason, string> = {
  'press-retry-screen-changed': 'The screen changed without proving the planned transition.',
  'press-retry-target-changed':
    'The original target changed without proving the planned transition.',
  'press-retry-no-effect': 'No effect was observed within the window.',
  'press-retry-keyboard-closed':
    'Only the keyboard closed: the scroll view around this control takes the first touch while the keyboard is open. Before this line, add a Tap on plain text in the same scroll view, such as a heading.',
  'press-retry-evidence-unavailable': 'The observation window did not provide enough evidence.',
};

// QaReN closed the keyboard itself, so a line that only wanted that has nothing left to do. The closing belongs to that
// line, though: without it a next step such as a Sign or a check would meet the open keyboard.
export const KEYBOARD_CLOSED_FIRST =
  'QaReN closed the keyboard before this Tap. If the line only closes the keyboard, delete it, or replace it with a Tap on plain text in the same scroll view, such as a heading, when the next step needs the keyboard closed.';

// The refusals of an unsent iOS Tap that reach the observation window; the others end the step before it.
const IOS_TAP_REFUSAL_CODES = [
  'APP_ALERT_INTERRUPTION',
  'LIVE_HIT_UNPROVEN',
  'TARGET_MOVED_BEFORE_DISPATCH',
] as const;

/** A refused iOS Tap's listed code, with the listed reason word of `LIVE_HIT_UNPROVEN`. */
export function iosTapRefusal(error: string | undefined): string | undefined {
  const code = IOS_TAP_REFUSAL_CODES.find((listed) => error?.startsWith(`${listed}:`));
  const word = liveHitRefusalWord(error);
  return word ? `${code}: ${word}` : code;
}

export function pressRetryDetail(
  reason: PressRetryReason,
  disposition: PressDisposition,
  closedFirst = false,
  iosRefusal?: string,
): string {
  const unsent = disposition === 'none';
  return [
    `ACTION_OUTCOME_UNCERTAIN: ${DETAILS[reason]}`,
    ...(unsent && iosRefusal ? [`The iOS runner refused the Tap: ${iosRefusal}.`] : []),
    unsent ? 'The original action was never sent.' : 'The original action may have taken effect.',
    ...(closedFirst ? [KEYBOARD_CLOSED_FIRST] : []),
  ].join(' ');
}

/** The only words of a fixed Press detail that a value sharing just letters with them leaves readable. */
export const IOS_TAP_REFUSAL_WORDS = [...IOS_TAP_REFUSAL_CODES, ...LIVE_HIT_REFUSAL_WORDS];

const IOS_TAP_REFUSALS = [
  ...IOS_TAP_REFUSAL_CODES,
  ...LIVE_HIT_REFUSAL_WORDS.map((word) => `LIVE_HIT_UNPROVEN: ${word}`),
];

const PRESS_DETAILS = PRESS_RETRY_REASONS.flatMap((reason) =>
  [false, true].flatMap((closedFirst) => [
    pressRetryDetail(reason, 'possible', closedFirst),
    ...[undefined, ...IOS_TAP_REFUSALS].map((refusal) =>
      pressRetryDetail(reason, 'none', closedFirst, refusal),
    ),
  ]),
);

const FIXED_PRESS_DETAILS = new Set([
  LATE_PRESS_PASS,
  ...PRESS_DETAILS,
  ...PRESS_DETAILS.map((detail) => `${LOGIN_BLOCK_FAILED}${detail}`),
]);

export const isFixedPressRetryDetail = (detail: string): boolean => FIXED_PRESS_DETAILS.has(detail);

const nativeComplete = (screen: Screen): boolean =>
  (screen.captureCoverage?.native ?? screen.coverage?.native) === 'complete';

/** Whether a read shows the app itself in front, with its whole native tree and no error screen. */
export const appFront = (screen: Screen): boolean =>
  screen.front === 'app' && nativeComplete(screen) && !screen.devError && !screen.renderError;

export function frameKey(element: Element): string | undefined {
  const rect = elementFrame(element);
  return rect ? [rect.x, rect.y, rect.width, rect.height].join(',') : undefined;
}

const visible = (element: Element): boolean =>
  !element.offscreen &&
  (element.visibilityEvidence ?? element.semantic?.visibility ?? 'visible') === 'visible';

const nativeVisible = (element: Element): boolean =>
  !element.ref.startsWith('react:') && visible(element);

function positiveFrame(element: Element): string | undefined {
  const rect = elementFrame(element);
  if (rect && Object.values(rect).every(Number.isFinite) && rect.width > 0 && rect.height > 0)
    return frameKey(element);
}

type TargetChange = 'unchanged' | 'changed' | 'unavailable';

function targetChange(original: Element | undefined, screen: Screen): TargetChange {
  const selector = original && elementSelector(original);
  const beforeFrame = original && positiveFrame(original);
  if (!original || !selector || !beforeFrame || !nativeVisible(original) || original.disabled)
    return 'unavailable';
  const quoted = selector.id ?? selector.text!;
  const target: Target = {
    quoted,
    phrase: quoted,
    exact: selector.id === undefined ? 'text' : 'id',
  };
  const identities = exactIdentities(screen, target, 'press');
  if (identities.length !== 1) return 'changed';
  const found = identities[0].element;
  if (!sameIdentity(found, original) || !nativeVisible(found) || found.disabled) return 'changed';
  const frame = positiveFrame(found);
  if (frame === undefined || frame !== beforeFrame) return 'changed';
  const resolution = prepareTarget({ kind: 'press', target }, screen);
  if ('ref' in resolution) return resolution.element === found ? 'unchanged' : 'changed';
  return 'refuse' in resolution ? 'changed' : 'unavailable';
}

// Title and ordered button labels of a system prompt, held in memory only.
export const promptSignature = (screen: Screen): string =>
  JSON.stringify([
    screen.elements.find((e) => e.kind !== 'button' && e.label !== undefined)?.label,
    screen.elements.flatMap((e) => (e.kind === 'button' && e.label !== undefined ? [e.label] : [])),
  ]);

// Android reads carry no app process number. The number would not show a prompt either: Android keeps the process of
// a crashed app while its error dialog is up. The owner of the window in front tells the two apart.
function dialogOwnerProven(before: Screen, current: Screen): boolean {
  const pid = before.appProcessIdentifier;
  if (pid === undefined && current.appProcessIdentifier === undefined)
    return current.permissionControllerFront === true;
  return (
    pid !== undefined &&
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    current.appProcessIdentifier === pid
  );
}

function dialogVote(before: Screen, current: Screen): string | undefined {
  if (
    current.front !== 'dialog' ||
    current.devError ||
    current.renderError ||
    !dialogOwnerProven(before, current)
  )
    return;
  const elements = current.elements.filter((e) => nativeVisible(e) && e.label?.trim());
  if (elements.some((e) => e.kind !== 'button') && elements.some((e) => e.kind === 'button'))
    return promptSignature({ ...current, elements });
}

function idEvidence(step: Step, target: Target, screen: Screen): LiteralVerdict {
  const identities = exactIdentities(screen, target, step.kind);
  if (identities.length === 0) return 'fail';
  if (identities.length !== 1) return 'unsure';
  if (step.kind === 'wait') return targetEvidence(target, screen);
  const element = identities[0].element;
  if (!nativeVisible(element) || element.disabled) return 'unsure';
  if (step.kind === 'press' || step.kind === 'fill') {
    const resolved = prepareTarget({ ...step, target }, screen);
    return 'ref' in resolved && resolved.element === element ? 'pass' : 'unsure';
  }
  return 'unsure';
}

function successorVotes(
  next: Item | undefined,
  screens: [Screen, Screen, Screen],
): { source: string; votes: LiteralVerdict[] } | undefined {
  if (!next) return;
  // The press reached its screen when the target an absence check names was there before and then left. These
  // reads carry no React per-host text; the vote only shows the press took effect, and the check keeps its own rule.
  if (next.kind === 'check' && next.absent) {
    const votes = screens.map((screen): LiteralVerdict => {
      const verdict = absenceEvidence(screen, next.text, undefined, 'unavailable').verdict;
      return verdict === 'absent' ? 'pass' : verdict === 'present' ? 'fail' : 'unsure';
    });
    return { source: 'absence', votes };
  }
  if (next.kind === 'check' && next.literal) {
    const votes = screens.map((screen) => literalEvidence(screen, next.text, 'contains').verdict);
    return { source: 'check', votes };
  }
  if (next.kind !== 'wait' && next.kind !== 'press' && next.kind !== 'fill') return;
  const target = next.target;
  if (target.quoted === undefined || (target.exact === 'text' && next.kind !== 'wait')) return;
  const id = { ...target, exact: 'id' } as const;
  const useId =
    next.kind !== 'wait' ||
    target.exact === 'id' ||
    (target.exact === undefined &&
      screens.some((screen) => exactIdentities(screen, id, 'wait').length > 0));
  const verdict = (screen: Screen): LiteralVerdict => {
    try {
      return useId ? idEvidence(next, id, screen) : targetEvidence(target, screen);
    } catch (error) {
      if (!(error instanceof ResolutionError)) throw error;
      if (!useId && literalEvidence(screen, target.quoted!, 'equals').verdict === 'fail')
        return 'fail';
      return 'unsure';
    }
  };
  return { source: useId ? 'id' : 'text', votes: screens.map(verdict) };
}

function appVote(
  next: Item | undefined,
  before: Screen,
  first: Screen,
  current: Screen,
): string | undefined {
  if (!appFront(first) || !appFront(current)) return;
  const evidence = successorVotes(next, [before, first, current]);
  const [a, b, c] = evidence?.votes ?? [];
  if (a === 'fail' && b === 'fail' && c === 'pass') return evidence?.source;
}

/** The caller supplies consecutive fresh, same-authority read-only captures. */
export function recoveredPressProven(
  next: Item | undefined,
  before: Screen,
  first: Screen,
  second: Screen,
): boolean {
  const screens: [Screen, Screen, Screen] = [before, first, second];
  if (!screens.every(appFront)) return false;
  const processes = screens.map((screen) => screen.appProcessIdentifier);
  if (
    processes.some((pid) => pid !== undefined) &&
    (!Number.isSafeInteger(processes[0]) ||
      processes[0]! <= 0 ||
      !processes.every((pid) => pid === processes[0]))
  )
    return false;
  const [a, b, c] = successorVotes(next, screens)?.votes ?? [];
  return a === 'fail' && b === 'pass' && c === 'pass';
}

/**
 * Whether one reading after the Tap shows the next quoted Wait's words, which its last reading before the Tap held
 * nowhere: neither in the phone's list nor in React's part, which also has words the phone draws and leaves out.
 */
export function wordsAppeared(next: Item | undefined, before: Screen, seen: Screen): boolean {
  if (next?.kind !== 'wait' || next.precondition || next.person) return false;
  if (next.target.quoted === undefined) return false;
  if (!appFront(before) || !appFront(seen) || appAlertInFront(before)) return false;
  if (before.appProcessIdentifier !== seen.appProcessIdentifier) return false;
  if (absenceEvidence(before, next.target.quoted, undefined, 'unavailable').verdict !== 'absent')
    return false;
  if (reactHolds(before, next.target.quoted)) return false;
  return successorVotes(next, [before, seen, seen])?.votes[1] === 'pass';
}

/**
 * Whether this complete reading no longer lists the quoted words on the screen. Not finding them is not enough: they
 * can be listed under another view, the keyboard or an app alert, and a field's line, `label: value`, is no element's
 * label. An element that still carries the words counts as gone only when its frame is known and off screen and it is
 * not a tall one that still fills half its scroll area; the join marks every React-only element off screen. Words the
 * platform stopped listing under a modal count as gone.
 */
export function wordsLeft(quoted: string, screen: Screen): boolean {
  if (!appFront(screen) || literalEvidence(screen, quoted, 'equals').verdict !== 'fail')
    return false;
  // Every line on the screen, those under the keyboard included, which `literalEvidence` leaves out.
  const lines = [...(screen.paintedText ?? screen.visibleText), ...(screen.labelText ?? [])];
  if (lines.includes(quoted)) return false;
  return screen.elements
    .filter((e) => e.label === quoted || e.testID === quoted)
    .every(
      (e) =>
        e.offscreen &&
        e.hiddenInView === undefined &&
        e.visibilityEvidence !== 'unresolved' &&
        !oversizedView(e)?.inView,
    );
}

export const seenAfterTapReason = (afterMs: number): string =>
  `seen ${(afterMs / 1000).toFixed(1)} s after the Tap was sent; no longer seen when this step looked`;

export class PressRetryEvidence {
  readonly initialUnchanged: boolean;
  readonly initialDialog: boolean;
  private readonly proofEligible: boolean;
  targetChanged = false;
  interrupted = false;
  proofReads = 0;
  private unexpectedFront = false;
  private expectedDialog = false;
  private appSignatureChanged: boolean;
  private lastReadStill = false;
  private readonly beforeApp: boolean;
  private previousVote?: string;

  constructor(
    private readonly before: Screen,
    private readonly first: Screen | undefined,
    private readonly next: Item | undefined,
    private readonly original: Element | undefined,
    disposition: PressDisposition,
    // The first readback showed nothing but the keyboard gone, and a scroll view takes the first touch here.
    private keyboardOnly = false,
  ) {
    this.beforeApp = appFront(before);
    const firstApp = first !== undefined && appFront(first);
    this.initialUnchanged = this.beforeApp && firstApp && !pressChangedScreen(before, first);
    this.initialDialog = first?.front === 'dialog';
    this.proofEligible =
      this.beforeApp && (disposition === 'possible' || disposition === 'observed');
    this.expectedDialog = this.initialDialog && next?.kind === 'dialog';
    this.unexpectedFront =
      (first !== undefined && first.front !== before.front && !this.expectedDialog) ||
      (this.initialDialog && !this.expectedDialog);
    this.appSignatureChanged = this.beforeApp && firstApp && !this.initialUnchanged;
  }

  get screenChanged(): boolean {
    return this.unexpectedFront || this.expectedDialog || this.appSignatureChanged;
  }

  resetRead(): void {
    this.previousVote = undefined;
    this.proofReads = 0;
    this.lastReadStill = false;
  }

  admit(current: Screen): void {
    let vote: string | undefined;
    this.lastReadStill = false;
    if (this.keyboardOnly) this.keyboardOnly = onlyKeyboardClosed(this.before, current);
    if (appFront(current)) {
      const change = targetChange(this.original, current);
      const changed = pressChangedScreen(this.before, current);
      if (this.beforeApp && changed) this.appSignatureChanged = true;
      if (change === 'changed') this.targetChanged = true;
      this.lastReadStill = this.initialUnchanged && !changed && change === 'unchanged';
      if (this.proofEligible && this.first)
        vote = appVote(this.next, this.before, this.first, current);
    } else if (current.front === 'dialog' && this.next?.kind === 'dialog') {
      this.expectedDialog = true;
      if (this.proofEligible) vote = dialogVote(this.before, current);
    } else if (current.front !== this.before.front) {
      this.unexpectedFront = true;
      this.interrupted = current.front === 'dialog' && !current.devError && !current.renderError;
    }
    this.proofReads = vote === undefined ? 0 : vote === this.previousVote ? 2 : 1;
    this.previousVote = vote;
  }

  failure(): PressRetryReason {
    if (this.unexpectedFront) return 'press-retry-screen-changed';
    if (this.keyboardOnly) return 'press-retry-keyboard-closed';
    if (this.targetChanged) return 'press-retry-target-changed';
    if (this.appSignatureChanged) return 'press-retry-screen-changed';
    return this.lastReadStill && !this.expectedDialog
      ? 'press-retry-no-effect'
      : 'press-retry-evidence-unavailable';
  }
}
