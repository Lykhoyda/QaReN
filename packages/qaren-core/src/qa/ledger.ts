import type { AttachRestart } from './admission-facts.js';
import type { AppAlertFacts } from './app-alert.js';
import type {
  CandidateExclusion,
  CollapsedCandidate,
  CoveredBy,
  GroundProof,
  ScrollBandReceipt,
} from './resolve.js';
import type { WirePlayProtect } from '../domain/play-protect-prompt.js';
import type { LiveCheckReason, OverlayHitReceipt } from './live-hit.js';
import type { PressEvidence } from './selection-press.js';
import type { MediaLatch, WithholdCause } from './privacy.js';
import type { ListedSummary } from './listed-private.js';
import type { DrawnCause } from './rendered-text.js';
import type { Item } from './plan.js';
import type { LinkPrompt } from './link-session.js';
import type { RequestFaultRuleSummary, RequestFaultSummary } from './request-faults.js';
import type { InterruptionDiagnostic, InterruptionScreenClass } from './recover.js';
// A declared row retains the plan line without recording a screen observation.
export type RowOutcome = 'pass' | 'fail' | 'retry' | 'declared';

export interface Selector {
  id?: string;
  text?: string;
}

export type LedgerPath = 'walk' | 'replay' | `replay→walk@${number}`;

// Worst coverage is retained for persistence; connection events determine recovery.
export const REACT_GAPS = ['unknown', 'incomplete', 'reconnected', 'lost'] as const;
export type ReactConnectionEvent = 'lost' | 'reconnected';

// The Fill ladder rung a fill row used: keyboard typing, in-app clear then typing, or the change handler.
export type FillMethod = 'already-set' | 'keyboard' | 'clear-type' | 'set-handler';

// Observed and expected lengths, shared prefix and suffix lengths, and whether only letter case differs.
export interface EntryMismatch {
  len: number;
  exp: number;
  prefix: number;
  suffix: number;
  caseEq: boolean;
}

export type CoverUnproven = 'suspect' | 'unchecked';

export interface LedgerRow {
  overlayChecks?: OverlayHitReceipt[];
  scrollBand?: ScrollBandReceipt;
  // Whether a clearance drag across plain layers was proven by a native witness, or why not.
  groundProof?: GroundProof;
  block: string;
  origin?: 'plan' | 'support';
  operationId?: number;
  line: number;
  text: string;
  attempt: number;
  kind: 'step' | 'check';
  resolvedBy: 'exact' | 'jev';
  ref?: string;
  screenshot?: string;
  screenshotWithheld?: WithholdCause;
  // What a passed literal check's screenshot showed of the text; fixed words, never the text that was read.
  drawnText?: 'whole' | 'cut' | 'unread' | 'not-run';
  // Why the drawn text was not read, or not run.
  drawnCause?: DrawnCause;
  // Passed iOS Waits only: a view may hide the element (`suspect`), or that could not be checked (`unchecked`).
  coverUnproven?: CoverUnproven;
  t: number;
  outcome: RowOutcome;
  reason?: string;
  unverifiedPress?: true;
  unverifiedDraw?: true;
  reactCoverage?: (typeof REACT_GAPS)[number];
  reactConnections?: ReactConnectionEvent[];
  timing?: RowTiming;
  // A fault step's rule as armed; the result line's requestFaults carries its match count.
  requestFault?: Omit<RequestFaultRuleSummary, 'matched'>;
  // A passed Open link line: how the app stood when the link was sent, and what QaReN did with the system's question.
  link?: { start: 'open'; prompt: LinkPrompt };
  selector?: Selector;
  // Typed and held character counts of an unverified fill, kept out of the masked reason.
  kept?: { typed: number; observed: number[] };
  // Characters typed into a field that changed only their letter case.
  caseNormalized?: { chars: number };
  // How a refused private fill differed, as counts only.
  entryMismatch?: EntryMismatch;
  // The system dialog button the runner proved it tapped.
  dialog?: { label: string; rect: { x: number; y: number; width: number; height: number } };
  method?: FillMethod;
  // The dismissal tier that hid a visible keyboard before this press.
  keyboardCleared?: 'native-control' | 'js';
  // QaReN closed the keyboard first because the scroll view around the control would have taken the first touch.
  firstTouchTaken?: true;
  // Why this step was sent again: a swallowed press, or a dismissed development error overlay.
  retryCause?: 'KEYBOARD_SWALLOWED_TAP' | 'DEV_REDBOX';
  // The overlay variant and dismissal attempt number, including failed attempts, never its text.
  devError?: {
    variant: 'redbox' | 'logbox';
    dismissal: number;
    afterAction?: true;
    proof?: 'next-test-id-appeared';
  };
  // A plain scroll that passed although nothing shows it moved the list: two dispatched attempts left the screen
  // unchanged, or an attempt on iOS changed the screen and left every view inside the list in place.
  scrollDetail?:
    | { status: 'no_visible_change' | 'no_visible_change_content_remains'; attempts: 2 }
    | { status: 'list_did_not_move'; attempts: 1 | 2 };
  // How long a step polled for its absent target (the first Tap or Fill after launch, or a Tap that follows a passed
  // Tap), or a failed literal check for its text.
  implicitWaitMs?: number;
  // What interruption recovery decided for this step; value-free.
  interruption?: InterruptionReceipt;
  // Same-label matches counted as the innermost same-label control inside them.
  collapsed?: CollapsedCandidate[];
  // Same-label candidates set aside on proof before the target was chosen or refused.
  candidateExclusions?: CandidateExclusion[];
  // What covered the target's centre before the tap.
  coveredBy?: CoveredBy;
  // iOS taps of this row sent after their live check gave no answer, counted per reason.
  inconclusivePresses?: Partial<Record<LiveCheckReason, number>>;
  // Authorised taps of this row whose reply was lost and whose journal answered unknown or was unreadable.
  pressOutcomeUnknown?: number;
  // A Double tap row: the runner's read-back that it sent both taps back to back.
  taps?: 2;
}

export interface InterruptionReceipt {
  considered: true;
  outcome: 'vetoed' | 'dismissed' | 'not-dispatched' | 'ambiguous' | 'did-not-disappear';
  veto?: InterruptionDiagnostic['veto'];
  provenance?: InterruptionDiagnostic['provenance'];
  // The plan line and step kind of the target behind a target veto.
  targetLine?: number;
  targetKind?: Item['kind'];
  soleDecline?: boolean;
  // When a dispatched decline stayed: the vertical centre, in points, of the control it aimed at.
  pressCentreY?: number;
  // The fixed class a dismissed screen was recognised as, when one applied.
  screenClass?: InterruptionScreenClass;
  // A permission opt-in declined although it followed the plan's own tap.
  afterPlannedPress?: true;
}

// One permission opt-in dismissal; a line repeats when one step declined two.
export interface DeclinedOptIn {
  line: number;
  afterPlannedPress: boolean;
}

// The value-free announcement that a plan line begins; its row later carries the same operationId.
export interface StepStart {
  operationId: number;
  line: number;
  kind: LedgerRow['kind'];
  t: number;
  mock?: MockStart;
}

// What the CLI needs to accept a mocked walk's rows and questions without judging the plan itself.
export interface MockStart {
  origin: NonNullable<LedgerRow['origin']>;
  // A support step's role and the plan operation it runs for.
  support?: 'login' | 'interruption';
  parent?: number;
  // Every question id this step may ask the model.
  asks: string[];
}

// Which fixed advice the CLI prints when one refusal code has several.
export type Remedy =
  | 'login-draw'
  | 'double-alert'
  | 'double-prompt'
  | 'stale-front'
  | 'walk-runner-down'
  | 'link-not-sent'
  | 'link-other-app'
  | 'link-asked-late';

export interface RefusalCause {
  code: string;
  message: string;
  // Reported on mocked walks only.
  remedy?: Remedy;
}

export interface LedgerFailure {
  step: number;
  seen: string;
  screenshot?: string;
  // Set only when a plan step's own judgment failed; no other failure may mark a saved plan broken.
  kind?: 'step';
  // The last observed screen, one suggested plan edit and the miss reason of a target-class failure;
  // subreason is also the reason of a step that ended ACTION_OUTCOME_UNCERTAIN, or `back-left-app`
  // for an Android Back after which the device's home activity was in front, or why a Sign or Draw
  // on line refused.
  screen?: ScreenNow;
  suggestion?: string;
  subreason?:
    | TargetMissDiagnostic['reason']
    | 'ambiguous'
    | 'previous-plan-press'
    | 'duplicate-id'
    | 'keyboard-covered'
    | 'back-left-app'
    | 'app-process-changed'
    | 'app-alert-in-front'
    | 'system-dialog-in-front'
    | 'app-alert-unanswered'
    | 'app-alert-not-closed'
    | 'text-cut'
    | DrawSubreason
    | UncertainReason;
  // Value-free facts of the app alert a step could not answer or close.
  appAlert?: AppAlertFacts;
  // Why a step failed; set only by the walker, never read from reason prose.
  cause?:
    | 'scroll_dispatch_failed'
    | 'scroll_context_changed'
    | 'scroll_target_absent'
    | 'scroll_container_unreachable'
    // An authored Hide the keyboard line ended uncertain or refused.
    | 'keyboard_hide'
    // QaReN closed the keyboard before a Tap that then ended uncertain.
    | 'keyboard_closed_first'
    // The Tap or drawing that stopped is the saved login block's own, not this step's; the second also says the above.
    | 'saved_login'
    | 'saved_login_keyboard_closed_first';
}

export interface BlockResult {
  key: string;
  outcome: 'pass' | 'fail';
  source: 'discovered' | 'replayed' | 'patched';
  saved?: false;
  unsavable?: string;
}

export type ContinuitySignal =
  | 'dev-client-picker'
  | 'first-run-tutorial'
  | 'runner-recovery'
  | 'runner-leak'
  | 'app-not-running'
  | 'app-process-changed'
  | 'dev-overlay'
  | 'app-process-gone'
  | 'app-process-unproven';

export interface ContinuityEvent {
  signal: ContinuitySignal;
  atMs: number;
  line?: number;
  counted: boolean;
  beforeAdmission?: boolean;
  detail?: {
    recoveryTier?: string;
    recoveryReason?: string;
    front?: string;
    fromPid?: number;
    toPid?: number;
    unresolved?: boolean;
    // The plan's own restart line expected this change.
    planned?: true;
  };
}

export const REACT_COVERAGE_LOST_MESSAGE =
  'React coverage was lost during the walk; native evidence alone cannot verify the run.';

export function appendContinuityEvent(events: ContinuityEvent[], event: ContinuityEvent): number {
  if (events.length < 16) {
    events.push(event);
    return 0;
  }
  const uncounted = events.findIndex((entry) => !entry.counted);
  if (event.counted && uncounted !== -1) {
    events.splice(uncounted, 1);
    events.push(event);
  }
  return 1;
}

export interface Ledger {
  playProtect?: WirePlayProtect;
  requestFaults?: RequestFaultSummary;
  pressEvidence?: PressEvidence;
  verdict: 'PASS' | 'FAIL';
  videoPublication?: 'eligible' | 'withheld-fill' | 'withheld-privacy' | 'unknown';
  videoPolicy?: 'strict' | 'non-strict' | 'undeclared';
  nonStrictPublication?: 'eligible' | 'withheld-secret';
  // The run ended holding a secret input, declared or promoted by a private fill target; a later continued check
  // inherits that tier.
  strictInputs?: true;
  // The walk saw or typed private text other than runtime inputs, or continued a run that did; a check continuing
  // from this one cannot mask that text, so it sends no screen to Jev and withholds media and screen text.
  privateHistory?: true;
  mediaWithheld?: {
    screenshots?: MediaLatch & { line: number; count: number };
    video?: MediaLatch & { line: number };
  };
  // Present when the request carried a list of private texts, so the CLI knows the walk applied it: counts and lines,
  // never a text. seen and unread cover the whole run, the clip and anything before it.
  listed?: ListedSummary;
  admittedAtMs?: number;
  // iOS: the app's process ended once while the session attached, and the app was started again.
  attachRestart?: AttachRestart;
  publishFromMs?: number;
  publicationInterrupted?: boolean;
  continuityEvents?: ContinuityEvent[];
  continuityEventsDropped?: number;
  path: LedgerPath;
  blocks: BlockResult[];
  blocksWritten?: string[];
  steps: LedgerRow[];
  jev: JevRollup;
  llmTurns: number;
  escapes: number;
  recoveries: number;
  declinedOptIns?: DeclinedOptIn[];
  speed?: LedgerSpeed;
  drawnText?: DrawnTextSummary;
  failure?: LedgerFailure;
  recipe?: { slug: string; markdown: string } | { unsavable: string };
}

export interface RefusedLedger extends Omit<Ledger, 'verdict'> {
  verdict: 'REFUSED';
  code: string;
  message: string;
  refusedPlanLine?: number;
  // The refused plan line had already sent an action to the app, so its state may have changed.
  refusedLineSent?: true;
  // Mocked walks only.
  remedy?: Remedy;
}

export type WalkResult = Ledger | RefusedLedger;

// The verdict never contradicts the rows: a failed row or block without a failure detail synthesizes one.
export function buildLedger(
  blocks: BlockResult[],
  steps: LedgerRow[],
  failure?: LedgerFailure,
  calls: readonly JevCall[] = [],
  path: LedgerPath = 'walk',
  recoveries = 0,
): WalkResult {
  const failedRow = [...steps].reverse().find((r) => r.outcome === 'fail');
  const failedBlock = blocks.find((b) => b.outcome === 'fail');
  if (!failure && (failedRow || failedBlock)) {
    failure = {
      step: failedRow?.line ?? 0,
      seen: failedRow?.reason ?? `block ${failedBlock?.key ?? ''} failed`,
      ...(failedRow?.screenshot ? { screenshot: failedRow.screenshot } : {}),
    };
  }
  const ledger: Ledger = {
    verdict: failure ? 'FAIL' : 'PASS',
    path,
    blocks,
    steps,
    jev: summarizeJev(calls),
    llmTurns: 0,
    escapes: 0,
    recoveries,
  };
  const speed = summarizeSpeed(steps);
  if (speed) ledger.speed = speed;
  const drawnText = summarizeDrawnText(steps);
  if (drawnText) ledger.drawnText = drawnText;
  if (failure) ledger.failure = failure;
  const gap = steps.find((row) => row.reactCoverage === 'lost');
  const connection = steps
    .flatMap(
      (row) =>
        row.reactConnections ??
        (row.reactCoverage === 'lost' || row.reactCoverage === 'reconnected'
          ? [row.reactCoverage]
          : []),
    )
    .at(-1);
  if (!failure && gap && connection !== 'reconnected') {
    const message = REACT_COVERAGE_LOST_MESSAGE;
    return {
      ...ledger,
      verdict: 'REFUSED',
      code: 'REACT_COVERAGE_LOST',
      message,
      failure: { step: gap.line, seen: message },
    };
  }
  return ledger;
}

export interface DrawnTextSummary {
  whole: number;
  cut: number;
  unread: number;
  notRun: number;
  causes?: Partial<Record<DrawnCause, number>>;
}

export function summarizeDrawnText(steps: readonly LedgerRow[]): DrawnTextSummary | undefined {
  const checked = steps.filter((row) => row.drawnText !== undefined);
  if (!checked.length) return undefined;
  const count = (outcome: LedgerRow['drawnText']) =>
    checked.filter((row) => row.drawnText === outcome).length;
  const causes: Partial<Record<DrawnCause, number>> = {};
  for (const { drawnCause } of checked)
    if (drawnCause) causes[drawnCause] = (causes[drawnCause] ?? 0) + 1;
  return {
    whole: count('whole'),
    cut: count('cut'),
    unread: count('unread'),
    notRun: count('not-run'),
    ...(Object.keys(causes).length ? { causes } : {}),
  };
}

export interface JevRollup {
  calls: number;
  medianMs: number;
  inputTokens: number;
  callDetails: JevCall[];
}

export function summarizeJev(calls: readonly JevCall[]): JevRollup {
  const sorted = calls.map((call) => call.ms).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianMs = !sorted.length
    ? 0
    : sorted.length % 2
      ? sorted[mid]
      : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  return {
    calls: calls.length,
    medianMs,
    inputTokens: calls.reduce((n, call) => n + (call.inputTokens ?? 0), 0),
    callDetails: [...calls],
  };
}

// A walk that ended without a verdict is a FAIL attributed to its in-flight step, else its last row; its rows cannot give a walk time.
export function ledgerWithoutResult(steps: LedgerRow[], seen: string, inFlight?: number): Ledger {
  const last = steps[steps.length - 1];
  const { speed: _speed, ...ledger } = buildLedger([], steps, {
    step: inFlight ?? last?.line ?? 0,
    seen,
    ...(last?.screenshot ? { screenshot: last.screenshot } : {}),
  });
  return { ...ledger, verdict: 'FAIL' };
}

export function screenshotName(index: number, line: number): string {
  return `screenshots/${String(index).padStart(2, '0')}-line${line}.png`;
}
import type { JevCall } from './questions.js';
import type { ScreenNow, TargetMissDiagnostic } from './target-miss.js';
import type { UncertainReason } from '../domain/qa-dispatch.js';
import type { DrawSubreason } from './draw.js';
import { summarizeSpeed, type LedgerSpeed, type RowTiming } from './row-timing.js';
