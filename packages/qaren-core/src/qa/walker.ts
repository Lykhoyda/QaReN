import { ledger as sendLedger } from './fixture/send-ledger.js';
import { DISPATCH_ACTIONS, DISPATCH_RESULT_CODES } from './diagnostics.js';
import { IOS_OWNER_PROMPT_REFUSAL } from './physical-read-only.js';
import type { ToolResult } from '../utils.js';
import {
  FULL_INTERACTION,
  INTERACTION_POLICY_VIOLATION,
  NAVIGATION_ONLY_DIALOG,
  NO_BACK_CONTROL,
  TARGET_NOT_TEST_ID,
  admitDispatch,
  iosBackControl,
  listedTestID,
  type InteractionPolicy,
} from './interaction-policy.js';
import {
  appAlertAnswer,
  appAlertPressOutcome,
  inAppAlert,
  sameFrontAppAlert,
  soleAlertAction,
  type AppAlertCounts,
  type AppAlertFacts,
} from './app-alert.js';
import type { AndroidFailureFront } from './android-front.js';
import { isMockWalk, mockWorldLost } from '../domain/mock-world.js';
import { MOCK_SCENARIO_LOST, mockRefusal } from './mock-scenario.js';
import { HIDE_LINE_BUDGET_MS, HIDE_SETTLE_MS, HIDE_UNCERTAIN } from '../domain/keyboard-hide.js';
import {
  DOUBLE_TAP_APP_ALERT_REFUSAL,
  DOUBLE_TAP_SYSTEM_PROMPT_REFUSAL,
  DOUBLE_TAP_UNCONFIRMED,
  DOUBLE_TAP_UNCONFIRMED_REASON,
  DOUBLE_TAP_UNSUPPORTED,
} from '../domain/double-tap.js';
import {
  type HideObservation,
  type KeyboardHideAdapter,
  runKeyboardHideLine,
} from './keyboard-hide.js';
import {
  AndroidFrontOperation,
  androidFrontScope,
  type AndroidRecoveryCut,
} from '../domain/android-front-operation.js';
import {
  frameKey,
  promptSignature,
  PressRetryEvidence,
  appFront,
  pressRetryDetail,
  IOS_TAP_REFUSAL_WORDS,
  iosTapRefusal,
  isFixedPressRetryDetail,
  KEYBOARD_CLOSED_FIRST,
  LATE_PRESS_PASS,
  LOGIN_BLOCK_FAILED,
  PRESS_RETRY_CONFIRM_LIMIT_MS,
  PRESS_RETRY_POLL_MS,
  recoveredPressProven,
  seenAfterTapReason,
  wordsAppeared,
  wordsLeft,
  PRESS_RETRY_READS,
  PRESS_RETRY_WINDOW_MS,
} from './press-retry.js';
import {
  hitProbeNote,
  OverlayHits,
  type HitProbeIdentity,
  type HitProbeResult,
  type HitProbeRead,
  hitProbeRead,
  hitProbeErrorReason,
  expiredHitProbeReason,
  type LiveCheckReason,
  type OverlayHitReceipt,
} from './live-hit.js';
import {
  selectionPressCandidate,
  outsideTargetChange,
  PRESS_NOT_REGISTERED_REASON,
  PRESS_OUTSIDE_CHANGE_REASON,
  selectionPressGuidance,
  type PressEvidence,
} from './selection-press.js';
import {
  cropImage,
  cropPng,
  decodePng,
  paintOver,
  stablePixelChange,
  type PixelCrop,
  type PixelScale,
} from './tap-pixels.js';
import type { TextReader } from './text-reader.js';
import {
  countedLines,
  type CountedLine,
  cutWords,
  firstRead,
  hostReads,
  judgeDrawn,
  literalCarriers,
  MAX_CARRIERS,
  paddedRect,
  textHosts,
  type DrawnCut,
  type DrawnNotRun,
  type DrawnUnread,
} from './rendered-text.js';
import { DRAW_PASS, type DrawObservation, LOGIN_DRAW_NOT_PROVEN, runDrawLine } from './draw.js';
import type { Segment } from '../domain/stroke-path.js';
import {
  applyLabelProvenance,
  type LabelProvenance,
  cleanProvenanceReadDiagnostic,
  unavailableProvenance,
  type ProvenanceReporter,
  type LabelProvenanceDiagnostic,
} from './label-provenance.js';
import {
  fillText,
  InputPrivacyRefusal,
  currentInputs,
  declareEcho,
  throwIfInputPrivacyRefused,
  withEchoScope,
} from './inputs.js';
import { isAbort, cancellationSignal, withDeadline } from '../domain/cancellation.js';
import { MIN_SCROLL_BAND_HEIGHT } from '../domain/scroll-gesture.js';
import {
  absenceAnchorOf,
  authoredTarget,
  fillLabels,
  parseStep,
  waitAllowanceMs,
  withoutWaitLimit,
  type Block,
  type Item,
  type RequiredApp,
  type Target,
} from './plan.js';
import { fieldPresence, type FieldView } from './field-presence.js';
import {
  LINK_COMMAND_FAILED,
  LINK_NOT_DELIVERED,
  LINK_NOT_SENT,
  LINK_NOT_SENT_SINCE_RESTART,
  LINK_PROMPT_OPEN,
  LINK_PROMPT_OTHER_APP,
  linkAskedLate,
  LINK_UNAVAILABLE,
  findsTarget,
  isLinkQuestion,
  isLinkTarget,
  linkValues,
  linkFrontMessage,
  linkScreenRefusal,
  planLineText,
} from './open-link.js';
import type { LinkContext, LinkSend, LinkSession } from './link-session.js';
import {
  type Element,
  nativeTypeOf,
  type Screen,
  type NativeNode,
  type VisibilityBlockerDiagnostic,
  pressChangedScreen,
  textHandleFrames,
  screenSignature,
  firstTouchOf,
  onKeyboard,
  dockedBarOf,
  alertPressEffect,
  appAlertInFront,
  behindAppAlert,
  insideAlert,
  elementFrame,
  elementWindowOrigin,
  elementViewport,
  applicationFrame,
  isNativeInput,
  describe,
  reactOnlyFactsOf,
  modalCoverDiagnostic,
  ancestorsOf,
  isScrollContainer,
  type ReactHostEvidence,
} from './screen.js';
import { clip, sameRect } from './native-presence.js';
import { CoverLook, type UnjudgedReason } from './cover-look.js';
import { dropPaint, judgeSighting, type EarlySighting } from './painted-cover.js';
import {
  type Resolution,
  type CentreCoverageDiagnostic,
  type ScreenDecision,
  CHECK,
  ResolutionError,
  quotedTapDiagnostic,
  HEADING_REQUEST,
  QUOTED_TAP_UNIQUE_ID,
  checkPictureRule,
  coverWords,
  decideScreen,
  questionIds,
  scrollPictureRule,
  afterTapPictureRule,
  waitPictureRule,
  type PictureRule,
  elementSelector,
  centreCovered,
  tapOnDockedBar,
  everyViewMayShow,
  waitCover,
  type PaintCover,
  openPoint,
  type Point,
  raisedCover,
  type RaisedCover,
  type UnreadCover,
  inKeyboardMarginOnly,
  inferredOverlayCoverage,
  overlayProbeCoverage,
  overlayProbeCandidates,
  clearanceBand,
  clearanceScroll,
  keyboardClearance,
  scrollTo,
  KEYBOARD_EDGE_INSET,
  keyboardFallbackTarget,
  fillHostInside,
  bindFillIdentity,
  bindDispatchIdentity,
  stepTarget,
  scrollUntilBand,
  plainScrollBand,
  type PlainScrollBand,
  scrollUntilEvidence,
  scrollTargetCovered,
  areaAtAlert,
  holdsControl,
  scrollUntilContainer,
  foreignOnBand,
  foreignNodesOnBand,
  foreignViewOnBand,
  groundWitnesses,
  plainLayersOn,
  scrollUntilStartBand,
  type CoveredBy,
  type GroundProof,
  type ScrollBandReceipt,
  nextUntilDrag,
  scrollUntilPlacement,
  horizontalScrollOwner,
  horizontalPlacement,
  horizontalScrollBand,
  sidewaysUntilBand,
  horizontalStartBand,
  sidewaysDragBand,
  sameScrollOwner,
  sameScrollOwnerIn,
  targetEvidence,
  aggregateTargetVisible,
  duplicateWaitSuggestion,
  targetNeedsPresence,
  presenceMiss,
  idIdentities,
  hiddenInPlaceElement,
  oversizedMiss,
  hiddenInputGap,
  hiddenInputPresence,
  wrapperPresence,
  fieldView,
  reactOnlyMiss,
  reactOnlyTarget,
  reactOnlyTimeout,
  reactOnlyViewport,
  visibleSelector,
  contend,
  prepareTarget,
  coverOwner,
  stillCovers,
  tapCoverOf,
  type TapCover,
  type CoverGap,
  excludedCandidate,
  nestedCandidate,
  probeIdentifiable,
  MAX_HIT_PROBES,
  type CandidateExclusion,
} from './resolve.js';
import { iosLists, listCover, type ListCover, type ListedDrag } from './list-cover.js';
import { isRaised } from './react-hit-test.js';
import {
  absenceEvidence,
  literalEvidence,
  onlyKeyboardClosed,
  soleKeyboardMiss,
  type AbsenceAnchor,
  type AbsenceEvidence,
  type AbsenceMatch,
  type KeyboardMiss,
  type LiteralNearMiss,
} from './evidence.js';
import { horizontalMotion, listStayed, scrollMotion } from './scroll-motion.js';
import {
  scrollBandTooSmall,
  type EndAtRest,
  type ScrollDirection,
} from '../domain/scroll-gesture.js';
import { scrollNavigationChange } from './scroll-navigation.js';
import {
  PRESSABLE_SUFFIX,
  applyContainmentFallback,
  exactIdentities,
  focusIdentityOf,
  sameIdentity,
} from './identity.js';
import {
  type BlockPlatform,
  type StoredBlock,
  loadBlock,
  literalCheck,
  loginStepsAllowed,
  readBlock,
  recipeMarkdown,
  serializeBlock,
  storedFits,
  writeBlock,
} from './blocks.js';
import type { CorpusScope } from '../domain/action-store.js';
import { keyboardEnterRefusal } from './keyboard-enter.js';
import {
  type Judge,
  type JevCall,
  JevError,
  guardedJudge,
  unavailableJudge,
  INTERRUPTION_QUESTION,
  checkVerdict,
  unreadSecureWithheld,
} from './questions.js';
import {
  type InterruptionDiagnostic,
  type OptInWithheld,
  type InterruptionProof,
  type InterruptionScreenClass,
  type LoginMarker,
  type OptInDecision,
  type PlannedSurface,
  type PressRecord,
  type RecoveryTarget,
  FIXED_CONTROL_WORDS,
  OPT_IN_ASKED_AGAIN,
  completeCapture,
  declinePressClosed,
  dismissCandidate,
  isDeclineLabel,
  isDeclinePress,
  loginWall,
  plannedSurface,
  optInDecision,
  optInShaped,
  normaliseLabel,
  pressRecord,
  recover,
  returnedOptIn,
  protectionLapses,
  soleDecline,
  surfaceGone,
  targetBehindInterruption,
} from './recover.js';
import type {
  BlockOutcome,
  BlockOutcomeDiagnostic,
  InterruptionRejectedDiagnostic,
  MediaWithheldDiagnostic,
  PressRetryDiagnostic,
  FillPrivacyDiagnostic,
} from './diagnostics.js';
import {
  launchMissSuggestion,
  missSuggestion,
  hiddenInPlaceSuggestion,
  oversizedSuggestion,
  type HiddenInPlaceNeed,
  isHiddenInPlaceSuggestion,
  screenNow,
  shown,
  targetMissDiagnostic,
  placeholderPairingGap,
  type TargetMissDiagnostic,
} from './target-miss.js';
import {
  PRESS_SELECTOR_MISS,
  PRESS_SELECTOR_REPORT,
  pressSelectorMiss,
  type PressPass,
  type PressSelectorReport,
} from './replay-press-diagnostic.js';
import {
  buttonId,
  hiddenFromAccessibility,
  frameText,
  hiddenTextButton,
  hiddenTextClause,
  hiddenTextUnnamedButton,
  hiddenTextUnnamedLocated,
  type HiddenText,
} from './hidden-text.js';
import {
  type MediaLatch,
  concealsScreen,
  INPUT_SCREEN_TEXT_WITHHELD,
  isPossibleInput,
  isPrivateInput,
  privateInputCause,
  MASK,
  ObservedPrivacy,
  matchPrivate,
  planLineBody,
  projectPlanLine,
} from './privacy.js';
import { renderReason, segments, type Reason } from './untrusted.js';
import type { RunnerRecovery } from './runner-recovery.js';
import { NativeSnapshotIncomplete, PrivateInputCaptureError } from './private-input.js';
import {
  appAlertProven,
  AppProcessGoneError,
  CaptureDeadline,
  emitCaptureDiagnostics,
  emitQuotedTargetDiagnostic,
  NativeCaptureError,
  type AndroidProcessGuard,
  type ProcessStanding,
} from './capture.js';
import {
  QaDispatchContext,
  QaDispatchError,
  asUncertainReason,
  asPressRetryReason,
  fillRetryRefused,
  pressDisposition,
  type BindingLost,
  type MovedCheck,
  type PressRetryReason,
  uncertainReason,
  uncertainReasonOf,
  type QaDispatchDiagnostic,
  type UncertainReason,
} from '../domain/qa-dispatch.js';
import {
  BACK_LEFT_APP,
  BACK_LEFT_APP_NEXT,
  judgeBackFront,
  type BackFront,
} from '../domain/front-window.js';
import {
  admitObservation,
  CAPTURE_BUDGET_MS,
  observationDeadline,
  observationUsable,
  NATIVE_PRESENCE_BUDGET_MS,
  PERSON_WAIT_MAX_MS,
  PHRASE_WAIT_BUDGET_MS,
  RESTART_WAIT_MS,
  WAIT_BUDGET_MS,
  type ObservationTiming,
  observeTiming,
  measureTiming,
  type TimingObserver,
  type TimingEvent,
} from './timing.js';
import { createRowTimer, separateRowOperations, type RowTiming } from './row-timing.js';
import {
  type BlockResult,
  type ContinuityEvent,
  appendContinuityEvent,
  type WalkResult,
  type LedgerFailure,
  type LedgerPath,
  type LedgerRow,
  type FillMethod,
  type EntryMismatch,
  type MockStart,
  type RefusalCause,
  type Selector,
  type StepStart,
  REACT_GAPS,
  buildLedger,
  screenshotName,
  REACT_COVERAGE_LOST_MESSAGE,
} from './ledger.js';
import type { CoverUnproven, InterruptionReceipt } from './ledger.js';
import {
  RequestFaultUnavailable,
  ruleSummary,
  type RequestFaultSession,
  answersFromFixture,
} from './request-faults.js';

export interface ActResult {
  settle?: Pick<TimingEvent, 'method' | 'ms' | 'probes'>;
  send?: TimingEvent['send'];
  executed?: boolean;
  ok: boolean;
  proven: boolean;
  error?: string;
  mutation?: 'none' | 'observed' | 'possible';
  // What a refused fill still proved; masked and unavailable pass unverified, mismatch fails.
  evidence?: 'masked' | 'unavailable' | 'mismatch' | 'case-normalized';
  // An unverified fill whose field changed only letter case; the count of characters typed.
  caseNormalized?: { chars: number };
  // The handler found more than one element for the target at dispatch: terminal, never retried.
  ambiguous?: boolean;
  // An unverified fill whose field held the same shorter value on every attempt, one length per attempt.
  kept?: { typed: number; observed: number[] };
  // A refused private fill's value-free difference from the requested text.
  entryMismatch?: EntryMismatch;
  // A no-mutation Fill that lost the input it bound before typing, and how.
  bindingLost?: BindingLost;
  // The view over the target, as the Android runner that refused the tap read it.
  cover?: TapCover;
  // The system dialog button the runner proved it tapped, with its frame; value-free.
  dialog?: { label: string; rect: { x: number; y: number; width: number; height: number } };
  // Android exact tap on an editable field: whether its keyboard was shown within the tap's settle budget.
  keyboardShown?: boolean;
  // The Fill ladder rung that produced this result.
  method?: FillMethod;
  // An iOS tap sent after its live check gave no answer, and the reason.
  liveCheck?: LiveCheckReason;
  // The runner's count of taps it sent in one double-tap gesture.
  taps?: 2;
  // An iOS tap on an app alert: the open app alerts before and after it.
  appAlert?: AppAlertCounts;
}

export type AndroidFrontHold =
  | 'runner-stale'
  | 'unproven'
  | 'moved'
  | 'not-closed'
  | 'press-refused'
  | 'repeated'
  | 'budget-exhausted'
  | 'app-not-restored';

export type AndroidFrontRecovery =
  | { kind: 'not-applicable' }
  | { kind: 'restored'; declined: boolean }
  | { kind: 'held'; reason: AndroidFrontHold; front?: AndroidFailureFront };

const RUNNER_EDGE_STALE =
  'RUNNER_COMMANDS_STALE: the active Android runner cannot check that the app is in front at its input; re-run, and if it repeats, update or reinstall the plugin.';

export interface WalkerDeps {
  // Absent where the run has no debugger connection to the app's JavaScript.
  requestFaults?: Pick<RequestFaultSession, 'arm'> & Partial<Pick<RequestFaultSession, 'check'>>;
  hitProbe?(
    ref: string,
    context: QaDispatchContext,
    generation: number,
    identity: HitProbeIdentity,
  ): Promise<HitProbeResult | HitProbeRead>;
  platform?: BlockPlatform;
  pressReadback?(evidence: PressEvidence | undefined): void;
  readLabelProvenance?(
    refs: string[],
    deadline: number,
    report: ProvenanceReporter,
  ): Promise<LabelProvenance[] | undefined>;
  privacy?: ObservedPrivacy;
  videoPolicy?: 'strict' | 'non-strict' | 'undeclared';
  // The device gives this run no screenshots: every one is withheld with this cause from the start.
  mediaUnavailable?: MediaLatch;
  // A physical iPhone, in any mode: recovery only reads, so it never taps, types or replays a login.
  readOnly?: true;
  // Absent means full: every step and recovery the walker knows may act.
  interaction?: InteractionPolicy;
  mediaWithheld?(event: MediaWithheldDiagnostic): void;
  pressRetry?(event: PressRetryDiagnostic): void;
  walkDeadlineMs?: number;
  judge?: Judge;
  interruptionVeto?: boolean;
  // An installed release build: its reads carry no React evidence.
  releaseApp?: boolean;
  // Android has no platform presence capture yet.
  presenceUnavailable?: boolean;
  publicationInterrupted?(): boolean;
  continuityEvents?(): ContinuityEvent[];
  continuityEventsDropped?(): number;
  // The plan line about to run, so continuity the snapshots observe carries it; undefined when none owns it.
  continuityLine?(line: number | undefined): void;
  // Awaited once every step is over and before the ledger says what may be published, which is all it can change.
  finishToastReads?(): Promise<void>;
  captureScreen(options?: {
    observation?: number;
    platformPresence?: boolean;
    everyView?: boolean;
    typography?: boolean;
    // An absence check's quoted words, compared with hidden views inside the app.
    absent?: string;
    // Android: also tell which words the screen shows, from one picture that never leaves the runner.
    textPaint?: true;
    timing?: TimingObserver;
    // A wait's remaining time: the capture rejects with CaptureDeadline once it is spent.
    budgetMs?: number;
    // Only a Tap or Fill target poll sets it: its budgeted read re-reads a dropped-node snapshot.
    droppedReread?: true;
    pressGuardRead?: true;
    hideGuardRead?: true;
  }): Promise<Screen>;
  // iOS development builds only: what a passed Wait, a Tap and a Fill are checked with, and by its layout a plain Scroll
  // whose presence read failed, a quoted Scroll until, and a drawing under an empty Toolbar. No other step judges by
  // either read.
  coverReads?: {
    layout(budgetMs: number): Promise<ReactHostEvidence | undefined>;
    everyView(budgetMs?: number): Promise<Screen>;
    // Where [scroll] with these arguments would touch down now.
    dragStart(
      direction: ScrollDirection,
      distance?: number,
      within?: NativeNode['rect'],
    ): { x1: number; y1: number } | undefined;
  };
  // One settle read after a planned Tap, joined without React; it leaves nothing a later step reads.
  settleScreen?(read: ToolResult): Promise<Screen | undefined>;
  // requireLiveHit: the runner taps only when its live hit read proves the target hittable.
  // keepKeyboard: iOS only, such a strict press for which the keyboard is never closed either.
  press(
    ref: string,
    context: QaDispatchContext,
    options?: {
      requireLiveHit?: true;
      keepKeyboard?: true;
      deferKeyboardDismissal?: true;
      requireExactAndroid?: true;
      doubleTap?: true;
    },
  ): Promise<ActResult>;
  fill(
    ref: string,
    text: string,
    context: QaDispatchContext,
    privateValue?: boolean,
    onPrivateInput?: () => void,
    alwaysRetype?: boolean,
    // withheldTap: why no tap may be sent; only a field that holds the text already passes then, or an empty one by a tap
    // at openPoint.
    options?: {
      requireLiveHit?: true;
      placeholder?: string;
      withheldTap?: string;
      openPoint?: Point;
    },
  ): Promise<ActResult>;
  // iOS only: type, proven only by a matching React read-back; testID identifies the pre-dispatch focus veto.
  typeFocused?(
    ref: string,
    text: string,
    testID: string | undefined,
    context: QaDispatchContext,
    requireFocused?: boolean,
    privateValue?: boolean,
    onPrivateInput?: () => void,
    alwaysRetype?: boolean,
  ): Promise<ActResult>;
  // iOS only: two exact enabled React reads before a focus tap; no dispatch context.
  fillAlreadySet?(
    testID: string,
    text: string,
    privateValue: boolean,
    onPrivateInput?: () => void,
  ): Promise<boolean>;
  // iOS only: positive React proof that the input with this testID is focused.
  reactFocused?(testID: string): Promise<boolean>;
  // iOS only: hides a visible keyboard, native tier then JS tier; none when neither proved it hidden.
  dismissKeyboard?(context: QaDispatchContext): Promise<'native-control' | 'js' | 'none'>;
  dismissAndroidKeyboard?(context: QaDispatchContext, screen: Screen): Promise<'js' | 'none'>;
  // iOS only: blur the focused input even when the native keyboard is hidden.
  blurFocusedInput?(context: QaDispatchContext): Promise<boolean>;
  // iOS only: Fill ladder rung 3, the input's change handler receives the whole value, then it is verified.
  setByHandler?(
    testID: string,
    text: string,
    context: QaDispatchContext,
    privateValue?: boolean,
    onPrivateInput?: () => void,
  ): Promise<ActResult>;
  // A value-free diagnostic line for the run log.
  note?(line: string): void;
  // clearance: pixels a keyboard-covered target's centre must travel; an adapter may size the swipe from it.
  // within: the visible part of the target's clip; an adapter starts the drag inside it.
  // endAtRest: the scroll places a target, so a drag that covers the clearance lifts without momentum;
  // `always` also holds a drag the band cuts short.
  // direction names the side the content comes from; `right` reveals what lies to the right.
  scroll(
    direction: ScrollDirection,
    context: QaDispatchContext,
    clearance?: number,
    within?: NativeNode['rect'],
    endAtRest?: EndAtRest,
  ): Promise<ActResult>;
  back(context: QaDispatchContext): Promise<ActResult>;
  // One straight stroke of a Sign or Draw on line, in capture-frame units.
  draw?(segment: Segment, context: QaDispatchContext): Promise<ActResult>;
  // Android only: what is in front after a planned Back lost its dispatch context; read-only, never resends.
  frontAfterBack?(): Promise<BackFront>;
  failureFront?(budgetMs: number): Promise<AndroidFailureFront | undefined>;
  // Android only: one decline of the optional Play Protect submission prompt for the current item.
  // cut() closes the item's sends before any decline; it reports whether the item may send again.
  recoverFront?(request: {
    marker: boolean;
    stale: boolean;
    budgetMs: number;
    cut(): AndroidRecoveryCut | undefined;
  }): Promise<AndroidFrontRecovery>;
  // Android only: authored Hide the keyboard's session adapter.
  keyboardHide?: KeyboardHideAdapter;
  // Sends an Open link line's link; absent where QaReN may not, such as on a physical iPhone.
  linkSession?: LinkSession;
  // button: the exact label a Tap chose on the iOS system prompt it read.
  dialog(
    action: 'accept' | 'dismiss' | { button: string },
    context: QaDispatchContext,
  ): Promise<ActResult>;
  screenshot(name: string): Promise<string | undefined>;
  comparisonScreenshot?(): Promise<Uint8Array | undefined>;
  // Reads the text a step's screenshot draws, or why this run never does; stepShot reads that file back.
  drawnText?:
    | {
        reader: Pick<TextReader, 'state' | 'ready' | 'read'>;
        stepShot(name: string): Promise<Uint8Array | undefined>;
      }
    | { off: 'platform' | 'installed-app' | 'reader-missing' };
  // Asks QaReN's own device runner when a step failed before sending anything; it may restart it once.
  recoverRunner?(): Promise<RunnerRecovery>;
  // check --pace: how long the screen stays as it is before the next paced step of the plan.
  paceMs?: number;
  now(): number;
  sleep(ms: number): Promise<void>;
  // sent: on a mock's plan row, whether its line had sent its own action to the app by then.
  row(row: LedgerRow, sent?: boolean): void;
  start?(start: StepStart): void;
  cancelled?(): boolean;
  diagnostic?(event: WalkerTimingDiagnostic): void;
  targetMiss?(event: TargetMissDiagnostic): void;
  labelProvenanceDiagnostic?(event: LabelProvenanceDiagnostic): void;
  fillPrivacy?(event: FillPrivacyDiagnostic): void;
  blockOutcome?(event: BlockOutcomeDiagnostic): void;
  interruptionRejected?(event: InterruptionRejectedDiagnostic): void;
  loginOutcome?(outcome: BlockOutcome): void;
  timing?: TimingObserver;
  rowTiming?(t: number): RowTiming;
  rowSettle?: TimingObserver;
  // The app process every capture must still belong to, set by the first capture unless known. iOS reads it from
  // the capture; Android, whose capture has none, with read beside each capture, never onto the screen.
  appProcess?: { expected?: number; read?(): Promise<number | undefined> };
  // Android, except a continued walk: whether the app still runs as the processes the walk was admitted with.
  processGuard?: AndroidProcessGuard;
  // Wait for the app to restart: how long the new process may take to show its screen, and the Metro a development
  // build must connect to again. Without metroPort the app is a release build, which has no debugger connection.
  appRestart?: { readyMs: number; metroPort?: number };
  hideDevMenu?(): Promise<ActResult>;
  // A configured login wall; an absent block means it was missing or unreadable.
  login?: { marker: LoginMarker; block?: Block };
}

export interface WalkerTimingDiagnostic {
  line: number;
  stage: 'decision' | 'dispatch';
  code:
    | 'ACCEPTED'
    | 'COMPLETED'
    | 'EVIDENCE_EXPIRED'
    | 'ITEM_DEADLINE_EXCEEDED'
    | 'ACTION_INTERRUPTED'
    | 'ACTION_CONTEXT_CHANGED'
    | 'RUN_CANCELLED'
    | 'ACTION_OUTCOME_UNCERTAIN'
    | 'TARGET_MOVED_BEFORE_DISPATCH'
    | 'CENTRE_COVERED'
    | 'SCREEN_EVIDENCE_INCOMPLETE'
    | 'MOCK_SCENARIO_LOST';
  at: number;
  acquisitionMs: number;
  observationAgeMs: number;
  authorizations?: number;
  action?: (typeof DISPATCH_ACTIONS)[number];
  ok?: boolean;
  nativeMutation?: 'none' | 'observed' | 'possible';
  resultCode?: (typeof DISPATCH_RESULT_CODES)[number];
  observation?: number;
  visibilityBlocker?: VisibilityBlockerDiagnostic;
  refusalDiagnostic?: QaDispatchDiagnostic;
  clearanceDiagnostic?: {
    predicate: Readonly<CentreCoverageDiagnostic> | null;
    scrollOrigin: 'offscreen-resolution' | 'centre-covered' | 'native-occlusion' | null;
    requestedDirection: 'up' | 'down' | null;
    targetCentreChanged: boolean | null;
    // Why the observation named no cover; null when it named one or never looked.
    coverGap?: WalkerCoverGap | null;
  };
}

// A cover gap, or why the one presence recapture could not settle a no-native-presence gap.
export type WalkerCoverGap = CoverGap | 'presence-recapture-incomplete' | 'target-not-recaptured';

interface Observation {
  overlayHits?: OverlayHits;
  id: number;
  screen: Screen;
  timing: ObservationTiming;
  platformPresence: boolean;
  // How long the process read after this capture took; it never counts against the step's time.
  askedMs?: number;
}

// The Fill ladder steps to rung 3 only inside this budget from the item's start.
const FILL_LADDER_BUDGET_MS = 120_000;
const ITEM_DEADLINE_EXCEEDED = 'VISIBILITY_UNSURE: ITEM_DEADLINE_EXCEEDED';
// About ten times the 85 to 97 ms the read took on the Test App.
const COVER_LAYOUT_MS = 1_000;
type RaisedHold = RaisedCover | UnreadCover | 'unlisted';
const namedHold = (hold: RaisedHold | 'looked' | undefined): RaisedCover | undefined =>
  typeof hold === 'object' && 'owner' in hold ? hold : undefined;
const unreadHold = (hold: RaisedHold | undefined): UnreadCover | undefined =>
  typeof hold === 'object' && 'unread' in hold ? hold : undefined;
const UNDER_RAISED =
  'a raised view lies over the middle of the target and may take its touch, so this tap was withheld';
// The answer to a tap that a raised view would take in place of its target: the runner cannot refuse it, since iOS calls
// the target hittable while any part of it shows.
const RAISED_OVER: ActResult = {
  ok: false,
  proven: false,
  executed: false,
  mutation: 'none',
  error: `FOCUS_TARGET_OCCLUDED: ${UNDER_RAISED}`,
};
const APP_ALERT_SEEN = 'a native alert from the app is in front';
const APP_ALERT_NEXT =
  'QaReN can retry the Wait once the app closes its alert and the target is visible.';
const APP_ALERT_SCROLL_NEXT =
  'Answer the alert in a step before this Scroll, such as a Tap on one of its buttons.';
// navigation-only mode and a phone answer no dialog, so a plan has no step to add there.
const startCoveredNext = (line: number, answerable: boolean): string =>
  `A system dialog covers the app, so QaReN could not look for the start text of line ${line}. Answer or close that dialog on the device, then run again.${
    answerable
      ? ' If it opens again in every run, add a block before this one with a step that answers it, such as Dismiss the dialog.'
      : ''
  }`;
const KEYBOARD_DISMISSED = '; the keyboard was dismissed before this tap';
const KEYBOARD_COVER_SUGGESTION =
  'Dismiss the keyboard with an in-app control before this step, or make the target accessible above it.';
const OFF_SCREEN_AFTER_SCROLL =
  'stayed off screen after one scroll: its centre is past the visible area or under the keyboard';
const REACT_ONLY_UNSEEN = 'is known to React but has no element on the visible screen';
// A witness's hit read starts only with this much of its observation's life left.
const WITNESS_READ_RESERVE_MS = 300;
// An Android Tap the runner refused as occluded, so nothing was sent.
interface TapOcclusion {
  refusal: string;
  cover?: TapCover;
  // The cover as the read after the refusal shows it.
  owner?: Element;
}
// Why the one clearance drag after a covered iOS refusal was withheld.
type WithheldDrag = 'no-scroll-area' | 'no-free-part' | 'read-late';
const WITHHELD_DRAG: Record<WithheldDrag, string> = {
  'no-scroll-area': 'it is in no scroll area',
  'no-free-part': 'no part of its scroll area is free of what lies in front or behind',
  'read-late': 'the read that would name what covers it was late or incomplete',
};
const stayedCovered = (phrase: string, why: WithheldDrag): string =>
  `"${phrase}" stayed covered; ${WITHHELD_DRAG[why]}, so nothing was scrolled`;
const INFERRED_FILL_UNAVAILABLE =
  'has no proven hit point under the inferred overlay; no clearance scroll was attempted';

// An overlay inferred from capture order alone: centre inside its clip, no keyboard in play.
const inferredOverlay = (facts: Readonly<CentreCoverageDiagnostic> | null) =>
  facts?.branch === 'overlay' && facts.viewportOutside === false && facts.keyboardVisible === false
    ? facts
    : undefined;

// The centre test found the centre inside a visible keyboard's frame.
const insideKeyboard = (facts: Readonly<CentreCoverageDiagnostic> | null) =>
  facts?.branch === 'keyboard';

// Strict focus, an unnamed input's placeholder identity and a withheld tap travel together; nothing when none applies.
const fillOptions = (
  strict: boolean,
  placeholder: string | undefined,
  withheldTap: string | undefined,
  openPoint: Point | undefined,
) =>
  strict || placeholder || withheldTap
    ? {
        ...(strict ? { requireLiveHit: true as const } : {}),
        ...(placeholder ? { placeholder } : {}),
        ...(withheldTap ? { withheldTap } : {}),
        ...(openPoint ? { openPoint } : {}),
      }
    : undefined;

// The runner's fixed reason word, or the bare code; never the rest of a native message.
const liveHitRefusal = (error: string | undefined): string =>
  error?.match(/LIVE_HIT_UNPROVEN: ([a-z-]+)/)?.[1] ??
  error?.match(/^[A-Z_]+/)?.[0] ??
  'unavailable';

// Why no live hit read decided an inferred overlay; empty for other covers.
const unaskedLiveHit = (
  kind: Item['kind'],
  platform: BlockPlatform | undefined,
  facts: Readonly<CentreCoverageDiagnostic> | null,
): string => {
  if (facts?.branch !== 'overlay') return '';
  const why =
    kind !== 'press' && kind !== 'fill'
      ? `a ${kind} keeps the inferred rule`
      : platform !== 'ios'
        ? 'this platform keeps the inferred rule'
        : facts.keyboardVisible !== false
          ? 'the keyboard is not proven hidden'
          : facts.viewportOutside !== false
            ? 'its centre is not inside its clip'
            : kind === 'fill'
              ? 'this cover is ineligible for a read-only hit probe'
              : undefined;
  return why ? `; no live hit read was asked: ${why}` : '';
};

// Capture-local geometry of the inferred cutter; labels, identifiers and values stay withheld.
const cutterText = (facts: Readonly<CentreCoverageDiagnostic> | null): string => {
  const cut = facts?.cutter;
  if (!cut) return '';
  const { x, y, width, height } = cut.frame;
  return `; inferred band cutter ${cut.ref} (${cut.kind}) at ${x},${y},${width},${height} moved the band ${cut.edge} from ${cut.before[cut.edge]} to ${cut.after[cut.edge]}`;
};

class EvidenceExpired extends Error {
  constructor(readonly itemExpired = false) {
    super(itemExpired ? ITEM_DEADLINE_EXCEEDED : 'EVIDENCE_EXPIRED');
  }
}

const unresolvedText = (quoted: string) =>
  new ResolutionError({
    refuse: 'VISIBILITY_UNSURE',
    reason: `"${quoted}" stayed unresolved: matching text has no trusted frame or the native snapshot is incomplete`,
  });

// Under a system dialog nothing of the app can be scrolled, left or reached; a scroll or back there would go to whatever answers it.
class DialogInFrontError extends ResolutionError {
  constructor(phrase?: string) {
    super({
      refuse: 'TARGET_NOT_FOUND',
      reason:
        phrase === undefined
          ? 'a system dialog is in front of the app; nothing behind it can be scrolled, left or reached until the dialog is answered'
          : `"${phrase}" is behind a system dialog; nothing of the app can be scrolled to or reached until the dialog is answered`,
    });
  }
}

// The runner withheld a touch because a system prompt opened first; only that prompt may be recovered from.
class LatePromptError extends ResolutionError {
  constructor() {
    super({
      refuse: 'SYSTEM_DIALOG_INTERRUPTED',
      reason: 'a system prompt opened over the app before the touch; that touch was not sent',
    });
  }
}

const dialogInFront = (phrase?: string) => new DialogInFrontError(phrase);

// Refusals about the step's own target; their failure carries the last observed screen.
export const LAUNCH_MISS = 'TARGET_NOT_FOUND_AFTER_LAUNCH';
// Fixed words naming a step's first reason in a refusal; any other code is named `other`.
const STEP_REASONS: ReadonlyMap<string, string> = new Map([
  ['TARGET_NOT_FOUND', 'target-not-found'],
  [LAUNCH_MISS, 'target-not-found-after-launch'],
  ['REPLAY_SELECTOR', 'replay-selector'],
  ['TARGET_AMBIGUOUS', 'target-ambiguous'],
]);
const TARGET_CODES: ReadonlySet<string> = new Set(STEP_REASONS.keys());

// Recovery's refused read replaces the step's error, so its refusal names the first reason in fixed words.
function withStepReason(
  refused: NativeSnapshotIncomplete,
  first: ResolutionError,
  screen: Screen,
  item: Item,
): NativeSnapshotIncomplete {
  let pairing: string | undefined;
  try {
    if (item.kind !== 'check') {
      const target = stepTarget(item);
      pairing = target && placeholderPairingGap(target, screen, item.kind);
    }
  } catch {
    // A diagnostic cannot change which refusal ends the step.
  }
  return new NativeSnapshotIncomplete(
    refused.nodes,
    [
      ...refused.causes,
      `step-reason=${STEP_REASONS.get(first.code) ?? 'other'}`,
      ...(pairing ? [`placeholder-pairing=${pairing}`] : []),
    ],
    refused.reads,
    refused.elapsedMs,
  );
}

export { WAIT_BUDGET_MS };

// A Wait's own within limit can be shorter than one screen read or judgment: a deadline failure that would
// otherwise blame capture health or uncertainty names that limit as the cause.
function lineLimitNote(item: Item, unfinished: string): string {
  if (item.kind === 'wait' && item.person !== undefined)
    return `; the ${item.timeoutMs! / 1000} s limit on line ${item.line} ended before ${unfinished}; a person step can wait up to ${PERSON_WAIT_MAX_MS / 1000} s`;
  return item.kind === 'wait' && item.timeoutMs !== undefined
    ? `; the ${item.timeoutMs / 1000} s within limit on line ${item.line} ended before ${unfinished}; raise or remove that limit if the screen needs longer`
    : '';
}
export const WAIT_POLL_MS = 500;
// The least time a failed literal check leaves its first read after recovery, so a busy computer that
// slows an ordinary read to a few seconds does not cut the one read that decides the check.
const FRESH_READ_MIN_MS = 5_000;
// Drawn text: the wait for an unfinished reader warm-up, then the time and rounds that confirm a cut.
const READER_WAIT_MS = 60_000;
const CUT_CONFIRM_MS = 20_000;
const CUT_ROUNDS = 2;
type DrawnResult =
  | { drawnText: 'whole' }
  | { drawnText: 'not-run'; drawnCause: DrawnNotRun }
  | { drawnText: 'unread'; drawnCause: DrawnUnread }
  | { drawnText: 'cut'; cut: DrawnCut; screen: Screen; shot: string };
const drawnNotRun = (drawnCause: DrawnNotRun) => ({ drawnText: 'not-run', drawnCause }) as const;
const drawnUnread = (drawnCause: DrawnUnread) => ({ drawnText: 'unread', drawnCause }) as const;
// An absence check passes only when absence held on one unchanged screen from the start of one read to the end of
// a later one this long after: a single read can land before a card renders or while it is still leaving.
export const ABSENCE_SETTLE_MS = 1_000;
export const SCROLL_ATTEMPTS = 6;

// The drag a Scroll until sends next, and the list it is for, if the screen lists one.
interface UntilDrag {
  list: Element | undefined;
  direction: ScrollDirection;
  distance: number | undefined;
  within: NativeNode['rect'];
  // As nextUntilDrag tells it. A sideways drag is never short.
  short: boolean;
}

// Undefined when the reading lost the frame of the list. Where what lies in front leaves the list no room for a drag, so
// that the step sends none, the drag asked about is the one that the whole list would get.
function listedDrag(
  { list, direction, distance, within }: UntilDrag,
  target: Target,
  screen: Screen,
  reads: NonNullable<WalkerDeps['coverReads']>,
): ListedDrag | undefined {
  const frame = list && elementFrame(list);
  const start =
    reads.dragStart(direction, distance, within) ??
    reads.dragStart(direction, distance, scrollUntilStartBand(target, screen));
  if ((list && !frame) || !start) return undefined;
  const { x, y } = elementWindowOrigin(list ?? screen.elements[0]) ?? { x: 0, y: 0 };
  const testID = list?.testID;
  return {
    list: frame && { ...frame, x: frame.x - x, y: frame.y - y },
    testID: screen.elements.filter((e) => e.testID === testID).length === 1 ? testID : undefined,
    sideways: direction === 'left' || direction === 'right',
    x: start.x1 - x,
    y: start.y1 - y,
  };
}

// The plan grammar refuses a sideways scroll without an until target, so only the until loop sees one.
function verticalScroll(direction: ScrollDirection): 'down' | 'up' {
  if (direction === 'left' || direction === 'right') {
    throw new Error(`a ${direction} scroll needs an until target`);
  }
  return direction;
}

// Why a sideways scroll-until sent no further drag, after the target's phrase.
const SIDEWAYS_MISS = {
  'not-in-row': 'is in no list that scrolls sideways',
  'no-row': 'is not on screen, and no list on screen scrolls sideways',
  'several-rows': 'could be in more than one list that scrolls sideways',
  'other-row': 'is no longer in the list the earlier scrolls moved',
} as const;

const COVER_WORDS: Record<Exclude<ListCover['kind'], 'view'>, string> = {
  modal: 'a React Native Modal',
  sheet: 'a native sheet',
  screen: 'a screen shown over this one',
};
const LIST_COVERED_NEXT =
  'close what covers the list in a step before this one, such as a Tap on its close control';
// Why a described Scroll stops undecided. Fixed text only: what QaReN could not judge can be private.
const SCROLL_UNDECIDED = {
  gaps: 'the visibility check did not find the target, but it could not judge every part of the screen, so QaReN did not scroll further',
  heading:
    'QaReN found no matching text that it can prove to be a heading or title, so it did not scroll further',
  unsure: 'QaReN could not tell whether the target is on screen, so it did not scroll further',
} as const;
const QUOTE_THE_SCROLL_TARGET =
  'Put the target\'s testID, or its exact text if that is not private, in quotes after until, such as until "Save". A quoted target needs no judgment.';

// How many sideways drags went out and on how many the list's own content moved.
function sentSoFar(
  sent: number,
  motion: { moved: number; still: number; unknown: number },
): string {
  if (sent === 0) return 'nothing was scrolled';
  const unknown = motion.unknown ? ` (${motion.unknown} not comparable)` : '';
  return motion.moved === 0 && !motion.unknown
    ? `the list did not move on ${sent === 1 ? 'the one scroll' : `any of ${sent} scrolls`}`
    : `the list moved on ${motion.moved} of ${sent} scrolls${unknown}`;
}
export const SCROLL_NO_VISIBLE_CHANGE =
  'SCROLL_NO_VISIBLE_CHANGE: two scrolls were dispatched and the screen did not change; this is not proof that the end of the content was reached';
const SCROLL_LIST_DID_NOT_MOVE =
  'SCROLL_LIST_DID_NOT_MOVE: the scroll was dispatched and the screen changed, but nothing inside the scroll view moved; it may be at its end, or a view over it may have taken the touch';
export const KEYBOARD_READY_MS = 1_500;
export const KEYBOARD_READY_CAPTURES = 3;
export const SCROLL_SETTLE_READBACKS = 3;

type KeyboardState = 'shown' | 'hidden' | 'unknown';

// Captures around a moved refusal only observe the keyboard; they never prove it moved the target.
function keyboardState(...screens: Screen[]): KeyboardState {
  if (screens.some((screen) => screen.keyboardVisible === true)) return 'shown';
  return screens.every((screen) => screen.keyboardVisible === false) ? 'hidden' : 'unknown';
}

const movedKeyboard = ({ keyboard }: { keyboard: KeyboardState }): string =>
  keyboard === 'unknown' ? '' : ` (keyboard ${keyboard})`;

const SIGHTING_SAID = '; a read showed the quoted words inside a longer text';

type WalkRow = Omit<LedgerRow, 'reason'> & { reason?: Reason };
type WalkFailure = Omit<LedgerFailure, 'seen'> & { seen: Reason };

export interface WalkOutcome {
  block: BlockResult;
  rows: WalkRow[];
  failure?: WalkFailure;
  refusal?: RefusalCause & { refusedPlanLine?: number; refusedLineSent?: true };
  pressEvidence?: PressEvidence;
  // Replay only: the line whose stored selector failed before mutation authorization.
  miss?: number;
  // Fill lines that typed into a private input; their block is never saved.
  privateFills?: number[];
  recoveries?: number;
}

export interface WalkOptions {
  origin?: LedgerRow['origin'];
  fromLine?: number;
  mode?: 'walk' | 'replay';
  recover?: boolean;
  login?: boolean;
  singleAttempt?: boolean;
  laterTargets?: readonly RecoveryTarget[];
  nextBlockItem?(): Item | undefined;
  // A support walk's parent operation, and the parent's own array for the rows it leaves.
  parent?: number;
  rows?: WalkRow[];
  // A nested login sends under its parent item's Android front operation and never recovers itself.
  frontOperation?: AndroidFrontOperation;
}

// A saved step's stored selector, matched whole in its own domain: test id to test id, label to whole label.
const storedIdentity = (element: Element, target: Target): boolean =>
  target.exact === 'id'
    ? element.testID === target.quoted
    : target.exact === 'text' && element.label === target.quoted;

const storedMatch = (screen: Screen, item: Item & { kind: 'press' | 'fill' }): boolean =>
  exactIdentities(screen, item.target, item.kind).some(({ element }) =>
    storedIdentity(element, item.target),
  );

// The fixed words of a saved first Tap's wait for its stored target (AI-867); no screen value enters them.
const afterStart = (link: number | undefined): string =>
  link === undefined ? 'after launch' : `after the link at line ${link}`;
const storedLaunchMiss = (target: Target, link: number | undefined): string =>
  `the saved step's stored ${target.exact === 'id' ? 'test id' : 'label'} was not found within its ${WAIT_BUDGET_MS / 1000} s allowance ${afterStart(link)}`;
const LOGIN_NEVER_BEGAN =
  'the login screen was on the screen, and the saved login never began for this step';
const LOGIN_BLOCK_MISSING = `${LOGIN_BLOCK_FAILED}${LOGIN_NEVER_BEGAN}: its block is missing, unreadable or saved for another app or platform`;
const storedLaunchOtherSurface = (link: number | undefined): string =>
  `another surface was in front of the app while the saved step waited for its stored target ${afterStart(link)}`;
const STORED_PRESEND_OTHER_SURFACE =
  "another surface was in front of the app on the saved step's last read before its Tap";
export const STORED_TARGET_ELSEWHERE =
  "the step's quoted text is on another element than the one this saved block stores; if that element is the step's target now, re-record the block";

// A saved first Tap that goes to its plan line instead may be answered there by what carries the plan's own quote.
const launchIdentityShown = (item: Item & { kind: 'press' }, screen: Screen): boolean => {
  const declared = item.declared;
  return (
    declared?.quoted === undefined ||
    exactIdentities(screen, item.target, 'press').length > 0 ||
    exactIdentities(screen, declared, 'press').length > 0 ||
    screen.elements.some(
      (element) => element.testID === declared.quoted || element.label === declared.quoted,
    ) ||
    hiddenFromAccessibility(declared, screen, 'exact') !== undefined
  );
};

// The refusal's own read lets a saved first Tap wait for its stored target only when it shows the app with neither
// the stored nor the authored identity anywhere on it, no login wall and nothing recovery would dismiss.
function storedLaunchEntry(
  item: Item & { kind: 'press' },
  screen: Screen,
  marker: LoginMarker | undefined,
): boolean {
  if (screen.front !== 'app' || launchIdentityShown(item, screen)) return false;
  if (marker && loginWall(screen, marker)) return false;
  const target = recoveryTarget(item);
  return (
    target !== undefined && dismissCandidate(screen, [target], undefined, 'surface') === undefined
  );
}

// On expiry, the last admitted app read shows the authored quote whole on another element while the stored identity
// is nowhere on it.
function storedTargetElsewhere(item: Item & { kind: 'press' | 'fill' }, screen: Screen): boolean {
  const declared = item.declared;
  if (declared?.quoted === undefined || screen.front !== 'app') return false;
  if (screen.elements.some((element) => storedIdentity(element, item.target))) return false;
  return screen.elements.some(
    (element) =>
      !element.offscreen &&
      ((declared.exact !== 'id' && element.label === declared.quoted) ||
        (declared.exact !== 'text' && element.testID === declared.quoted)),
  );
}

const recoveryTarget = (item: Item): RecoveryTarget | undefined => {
  if (item.kind === 'check')
    return {
      ...(item.literal ? { quoted: item.text } : {}),
      phrase: item.text,
      kind: 'check',
      line: item.line,
    };
  const target = stepTarget(item);
  if (!target) return undefined;
  return {
    ...target,
    kind: item.kind,
    line: item.line,
    ...(item.declared ? { declared: item.declared } : {}),
  };
};

function markContinuity(
  sequence: WalkSequence,
  event: Omit<ContinuityEvent, 'atMs' | 'counted'>,
): void {
  sequence.continuityEventsDropped =
    (sequence.continuityEventsDropped ?? 0) +
    appendContinuityEvent((sequence.continuity ??= []), {
      ...event,
      atMs: Date.now(),
      counted: true,
    });
  sequence.publicationInterrupted = true;
}

// The allowance a Tap or Fill holds for its target to appear.
interface LaunchWait {
  startedAt: number;
  // The line of the passed Tap or Open link that armed it; none: launch.
  afterTap?: number;
  // That line is an Open link line.
  afterLink?: true;
  // A link line passed after launch and before this step, the first to use the launch allowance: its miss is about
  // the screen the link opened, not the app's first screen.
  sinceLink?: number;
  // A saved step's own selector, when its re-walk holds the launch allowance. The plan line takes its usual looks
  // first. From `begun` on only this selector ends the wait, and the plan line decides nothing until this selector
  // is found or a login ran.
  stored?: {
    item: Item & { kind: 'press' | 'fill' };
    // The refusal the wait began on.
    begun?: ResolutionError;
    lastRead?: Screen;
  };
}

export interface WalkSequence {
  observation: number;
  // Authorized dispatches across this walk and every nested recovery or login walk that shares it.
  authorizations?: number;
  captureUnknown?: boolean;
  devOverlayAccepted?: true;
  latch?: {
    line: number;
    windowLine?: number;
    secretWindow?: { cause: MediaLatch; line: number };
  };
  screenshots?: { cause: MediaLatch; line: number; count: number };
  operation?: number;
  stepBudgets?: Map<
    number,
    { startedAt: number; deadline?: number; devErrorDismissals: number; looked?: true }
  >;
  // What still covered the list when a saved scroll step had missed its stored selector, with the operation of its
  // line. This cover has had its time to leave, so the walk of the line from the plan's words sends no drag.
  coverWaited?: { operation: number; by: ListCover };
  // The last cover that a Scroll until named over a list that iOS lists, by operation, also once a read let a drag go:
  // the next drag may start elsewhere. A step that starts again, as after a late system prompt, still knows it.
  namedCovers?: Map<number, ListCover>;
  publicationInterrupted?: boolean;
  continuity?: ContinuityEvent[];
  continuityEventsDropped?: number;
  momentum?: boolean;
  planPassed?: boolean;
  window?: { fromMs: number; typed: number };
  // System prompts recovery declined in this run; a repeat ask is the plan author's to answer.
  declinedPrompts?: Set<string>;
  // passedSince: a later planned item passed while a decline control stayed on screen.
  plannedPress?: PlannedSurface & { line: number; passedSince?: boolean; record?: PressRecord };
  // Permission opt-ins recovery declined in this run, by signature; a repeat ask is never tapped again.
  declinedOptIns?: Set<string>;
  // One entry per permission opt-in dismissal in this run.
  optInDeclines?: Array<{ line: number; afterPlannedPress: boolean }>;
  // Armed at launch and after a login replay; the next top-level Tap or Fill spends it. An object only when a
  // replay miss hands the unused allowance on to the re-walk of the same line, which keeps its deadline.
  // 'link' when a link line passed while it was armed; tapWait then holds that line.
  launchWait?: boolean | 'link' | LaunchWait;
  // Armed by each passed top-level Tap or Open link, with its line; the next top-level Tap spends it. startedAt
  // is set only when a replay miss hands the allowance on to the re-walk of the same line, which keeps its
  // deadline.
  tapWait?: { line: number; startedAt?: number; link?: true };
  // The line of a passed iOS Open link whose own question never came. Until the plan answers a question about a
  // link or the next link line passes, recovery ends the run at one instead of declining it. An iOS app that
  // restarts ends the run by itself.
  linkUnasked?: number;
  // When the plan's last acting or waiting step passed; a paced step counts its wait from here. Unset until the
  // first action passes, so nothing waits before it.
  screenSince?: number;
  // The first reading after a Tap's send that showed the words of the quoted Wait right after it, or a later one
  // without the views that were over them in the first.
  seenAfterTap?: EarlySighting & {
    item: Item & { kind: 'wait' };
    selector: Selector | undefined;
    afterMs: number;
  };
  // The lines of the plan's quoted Waits a read showed inside a longer text: a Wait may open the block after its
  // Tap, and a re-walk keeps what the replay read.
  partials?: Set<number>;
  // Authorized dispatches a top-level plan item made for its own action that reached or may have
  // reached the app. A recovery's, a login replay's included, are not that line's action, and one the
  // runner attests sent no input, such as a stroke its front guard blocked, is not counted.
  stepSends?: number;
  // A top-level plan line passed by finding its target, so the app has drawn in this run. What the process
  // before a planned restart drew says nothing about the new one.
  targetFound?: true | 'before-restart';
  // The top-level item being walked and its own send count when it started: a refusal on its line
  // says whether that line had already sent its own action to the app.
  planItem?: { line: number; sends: number };
  // A Sign or Draw on line that passed unverified: the next Tap, Fill, Wait or check proves it
  // (proving is that item's line), or the run refuses DRAW_NOT_PROVEN on that item. before is the
  // read the first stroke was sent against: an absence check proves the draw only when its text
  // was there on that read.
  unverifiedDraw?: { line: number; before?: Screen; proving?: number; notProven?: string };
  // Ends the plan item being walked with its own refused row, for an error that left the walk.
  refuseActive?(cause: RefusalCause): WalkOutcome | undefined;
}

function screenshotLatch(privacy: ObservedPrivacy, deps: WalkerDeps): MediaLatch | undefined {
  return deps.mediaUnavailable ?? privacy.screenshotLatch(deps.videoPolicy);
}

function recordMediaLatch(
  privacy: ObservedPrivacy,
  sequence: WalkSequence,
  deps: WalkerDeps,
  line: number,
): void {
  const latch = privacy.latched();
  if (latch && !sequence.latch) sequence.latch = { line };
  const shotLatch = screenshotLatch(privacy, deps);
  if (shotLatch && !sequence.screenshots) {
    sequence.screenshots = { cause: shotLatch, line, count: 0 };
    try {
      deps.mediaWithheld?.({
        kind: 'media-withheld',
        scope: 'screenshots',
        cause: shotLatch,
        line,
      });
    } catch {
      // Diagnostics cannot change the walk.
    }
  }
  if (privacy.windowLatched() && sequence.latch && sequence.latch.windowLine === undefined)
    sequence.latch.windowLine = line;
  const secret = privacy.secretWindowLatched();
  if (secret && sequence.latch && secret !== sequence.latch.secretWindow?.cause)
    sequence.latch.secretWindow = { cause: secret, line };
}

// A development error overlay is a known cause: its own Dismiss runs at most this often per step.
export const DEV_ERROR_DISMISSALS = 3;

// Closed causes of a DEV_REDBOX refusal; the messages carry no app text.
const DEV_ERROR_REFUSALS = {
  REPEATED: `a development error overlay was still in front after ${DEV_ERROR_DISMISSALS} dismissals in this step; nothing else was tapped`,
  DISMISS_FAILED: "the development error overlay's Dismiss control was not dispatched",
  NO_SAFE_DISMISS:
    'a development error overlay is in front with no single Dismiss control to press; nothing was tapped',
  CLEARANCE_UNPROVEN: 'the development error overlay was not proven gone after Dismiss',
  ACTION_UNCERTAIN:
    "a development error overlay appeared after the step's action was sent; it was not dismissed and the step was not replayed",
} as const;
type DevErrorRefusal = keyof typeof DEV_ERROR_REFUSALS;
const DEV_ERROR_RECURRENCE =
  'a development error overlay appeared again after one was already dismissed in this run; nothing was dismissed or replayed';

// The runner's refusal code only: a value-free token, never the message after it.
const refusalCode = (error: string | undefined): string | undefined =>
  /^([A-Z][A-Z0-9_]{2,63}):/u.exec(error ?? '')?.[1];

const FRAME = String.raw`(-?\d+(?:\.\d+)?(?:,-?\d+(?:\.\d+)?){3})`;
const IDENTITY = String.raw`(?: \((?:[A-Za-z]{1,32}(?:\(\d{1,3}\))?), (?:label \d+ chars|no label), (has id|no id)\))?`;
const MOVED = new RegExp(
  `retained ${FRAME}${IDENTITY}; live ${FRAME}${IDENTITY}(?:; labels (?:match|differ), ids (?:match|differ))?; delta ${FRAME}`,
  'u',
);
function movedGeometry(error: string | undefined) {
  const m = MOVED.exec(error ?? '');
  if (!m) return undefined;
  const frame = (text: string) => text.split(',').map(Number);
  return {
    retained: frame(m[1]),
    live: frame(m[3]),
    delta: frame(m[5]),
    ...(m[2] ? { path: m[2] === 'has id' ? 'identifier' : 'label' } : {}),
  };
}

const PREVIOUS_PLAN_PRESS =
  '; the previous planned press succeeded; the next target was not found; automatic app dismissal was withheld';

const SCREEN_CLASS_NAMES: Record<InterruptionScreenClass | 'app', string> = {
  app: 'an app screen',
  'permission-opt-in': 'a permission opt-in',
};

// Capture and process refusals, ambiguity and the replay-miss path are never recovered.
const UNRECOVERABLE = new Set([
  'DEV_REDBOX_ACTION_UNCERTAIN',
  'SCROLL_NAVIGATED',
  'SCROLL_UNSETTLED',
  'REPLAY_SELECTOR',
  'TARGET_AMBIGUOUS',
  'SCREEN_EVIDENCE_INCOMPLETE',
  'APP_PROCESS_CHANGED',
  'APP_PROCESS_UNKNOWN',
  INTERACTION_POLICY_VIOLATION,
  NAVIGATION_ONLY_DIALOG.refuse,
  IOS_OWNER_PROMPT_REFUSAL.code,
  'SYSTEM_ALERT_UNREADABLE',
]);

// Refusals of the input policy, and a prompt QaReN cannot answer: the run ends refused, not as a failed step of the app.
const SENT_NOTHING_REFUSALS: ReadonlySet<string> = new Set([
  INTERACTION_POLICY_VIOLATION,
  NAVIGATION_ONLY_DIALOG.refuse,
  IOS_OWNER_PROMPT_REFUSAL.code,
  'SYSTEM_ALERT_UNREADABLE',
]);

// What a Tap in words refuses with when the screen's facts cannot be put to the judge: a press capability
// nothing proves, or React items that share a testID.
const UNDECIDED_TAP: ReadonlySet<string> = new Set([
  'SCREEN_EVIDENCE_INCOMPLETE',
  'AMBIGUOUS_REFS',
]);

const QUOTE_THE_TARGET =
  "write the Tap with the control's label or testID in quotes, which needs no judgment";

// Fixed text only: a literal failure repeats the plan's own literal and no app text.
const NEAR_MISS: Record<LiteralNearMiss, string> = {
  'not-visible':
    ' (not-visible: a node with this text exists but is reported not visible or is outside the viewport)',
  'not-literal-kind':
    ' (not-literal-kind: a node with this text exists but is not counted as literal text)',
};

// Fixed words for what is in front of the app: it ends a literal check's wait, and a press on a docked bar is not sent.
const SETTLE_ENDED_BY: Record<Exclude<Screen['front'], 'app'>, string> = {
  dialog: 'a system dialog',
  'dev-menu': 'the development menu',
  'dev-fab': 'the development floating button',
  'dev-redbox': 'a development error overlay',
  picker: 'a picker',
};

// The screen an absence check is read on, from the same choice the parser refuses a plan without.
export function absenceAnchor(
  items: readonly Item[],
  check: Item & { kind: 'check' },
): (AbsenceAnchor & { line: number }) | undefined {
  const anchor = absenceAnchorOf(items.slice(0, items.indexOf(check)), check.text);
  if (anchor?.kind === 'wait' && anchor.target.quoted !== undefined)
    return {
      kind: 'wait',
      quoted: anchor.target.quoted,
      ...(anchor.target.exact ? { exact: anchor.target.exact } : {}),
      line: anchor.line,
    };
  return anchor?.kind === 'check'
    ? { kind: 'check', text: anchor.text, line: anchor.line }
    : undefined;
}

const ABSENCE_MATCH: Record<AbsenceMatch, string> = {
  text: 'in visible text',
  label: 'in an accessibility label',
  testID: 'as the testID of a visible element',
  toast: 'in a toast',
};

const CLEAR_FRONT = {
  answer: 'add a step before this line that answers or closes what is in front of the app',
  picker:
    'return to the app from the picker in front of it, put a Wait for the intended screen before this line, then re-run',
  byHand: 'close what is in front of the app before you re-run',
} as const;

// answers: a line may answer or close what is in front. Never promise that a Wait clears the dev menu: the app behind it
// can still be read, so the Wait finds its target there and the recovery that hides the menu never starts. Nothing in a
// plan leaves the launcher or its tutorial, and no one step takes the menu's floating button away.
function clearFrontStep(front: Screen['front'], answers: boolean): string {
  if (front === 'picker') return CLEAR_FRONT.picker;
  return answers && front !== 'dev-fab' ? CLEAR_FRONT.answer : CLEAR_FRONT.byHand;
}

// The next action of a check QaReN could not decide, in fixed words: the failure's own text keeps the cause. Another
// text replaces the check only where it proves the same thing: one that merely shows would pass over a real fault.
const KEEP_UNSURE_CHECK =
  'Otherwise keep this line, find in the report what kept it unsure, then re-run.';
const UNSURE_CHECK_NEXT = {
  read: 'Re-run once; if it repeats, report the failure with the run id.',
  absent: `If a text that is not private shows only when this one is gone, check for that text instead. ${KEEP_UNSURE_CHECK}`,
  anchor: 'Add a Wait before this line for the screen the check is meant for, then re-run.',
  literal: `If another text that is not private proves the same thing, check for that text instead. ${KEEP_UNSURE_CHECK}`,
  phrase: `If one exact text that is not private proves this, put that text in quotes on this line. ${KEEP_UNSURE_CHECK}`,
} as const;

// The fixed advice a saved login block's failure may hand to the step it interrupted; no other words of it may.
const SAVED_LOGIN_ADVICE: ReadonlySet<string | undefined> = new Set([
  ...Object.values(UNSURE_CHECK_NEXT),
  ...Object.values(CLEAR_FRONT),
  KEYBOARD_CLOSED_FIRST,
]);

function absenceUnsureNext(evidence: AbsenceEvidence | undefined, clearFront: string): string {
  // The reads did not finish, so another check would not be decided either.
  if (!evidence || evidence.verdict === 'present') return UNSURE_CHECK_NEXT.read;
  if (evidence.verdict === 'unsure' && evidence.cause === 'anchor') return UNSURE_CHECK_NEXT.anchor;
  if (evidence.verdict === 'unsure' && evidence.cause === 'front') return clearFront;
  return UNSURE_CHECK_NEXT.absent;
}

function absenceUnsure(
  text: string,
  evidence: AbsenceEvidence | undefined,
  front: Screen['front'],
  anchor: (AbsenceAnchor & { line: number }) | undefined,
  privacy: ObservedPrivacy,
): string {
  const opening = `CHECK_UNSURE: the absence of "${text}" was not proven`;
  const allowance = `the check's ${WAIT_BUDGET_MS / 1000} s allowance`;
  if (!evidence) return `${opening}: no read of the screen finished within ${allowance}`;
  if (evidence.verdict === 'absent')
    return `${opening}: the screen did not stay unchanged without it for ${ABSENCE_SETTLE_MS / 1000} s before ${allowance} ended`;
  // Reached only when a read stalled after the target was seen with time left for a pass.
  if (evidence.verdict === 'present')
    return `${opening}: it was on the last read that finished, and the next read did not finish within ${allowance}`;
  // The view the app's developer can give a size to; the stricter rule beside it holds until then.
  const ids = 'sizeless' in evidence ? (evidence.sizeless ?? []) : [];
  const beside =
    ids.length === 0
      ? ''
      : `; the screen also holds ${ids.length === 1 ? 'a view' : `${ids.length} views`} with a testID and no width or height (${buttonId(ids[0], privacy)}${ids.length > 1 ? ' and others' : ''}), beside which QaReN doubts every view the phone may leave out`;
  switch (evidence.cause) {
    case 'front':
      return `${opening}: ${front === 'app' ? 'something other than the app' : SETTLE_ENDED_BY[front]} was in front of the app on the last read`;
    case 'incomplete':
      return `${opening}: the last read of the screen was incomplete or could not resolve where the text is`;
    case 'react':
      return `${opening}: the last read of the screen was incomplete: React's text, which carries views hidden from accessibility, was not read completely`;
    case 'hidden-unread': {
      const names = evidence.types.map((type) => /^\w{1,60}/.exec(type)?.[0] ?? 'unnamed');
      const kinds = names.length > 3 ? [...names.slice(0, 3), 'and others'] : names;
      const one = evidence.views === 1;
      return `${opening}: the screen was read completely, but QaReN cannot read all words of ${evidence.views} ${one ? 'view that is hidden, has' : 'views that are hidden, have'} no size or may be missing from the phone's list (${kinds.join(', ')}), so it may be there; check for what replaced it instead${beside}`;
    }
    case 'mounted':
      return `${opening}: a view carrying it is still mounted, so it is not proven gone (it may be outside the visible area, under the keyboard, hidden, behind a modal, spoken under another label or otherwise missing from the phone's list); close what covers it, scroll to it, or check after it is removed${beside}`;
    case 'anchor': {
      const name = anchor?.kind === 'wait' ? anchor.quoted : anchor?.text;
      return `${opening}: "${name}" from line ${anchor?.line}, the screen it is checked on, was not on the last read; add a Wait for the screen the check is meant for`;
    }
    case 'toast-unreadable':
      return `${opening}: a toast of the app was on screen whose words Android does not expose, so it may be there`;
    case 'toast-queued':
      return `${opening}: the app had queued a toast carrying it that was not yet shown on the last read`;
    case 'toast-clipped':
      return `${opening}: a toast of the app carries it after the second line break, where Android can cut a toast short`;
    case 'toast-probe':
      return `${opening}: the last read of the screen could not check whether the app was showing a toast`;
  }
}

// The step that was to prove an unverified draw failed: its failure names the draw, as its row does.
function afterUnverifiedDraw(outcome: WalkOutcome, sequence: WalkSequence): WalkOutcome {
  const pending = sequence.unverifiedDraw;
  const failure = outcome.failure;
  if (!pending || pending.notProven || !failure || pending.proving !== failure.step) return outcome;
  return {
    ...outcome,
    failure: {
      ...failure,
      seen: [...segments(failure.seen), `; after the unverified draw on line ${pending.line}`],
    },
  };
}

// Retry a mutation once only when read-back failed and the screen provably did not move.
// Each block, including a nested login replay, gets its own declared-echo scope.
export function walkBlock(
  ...args: Parameters<typeof walkBlockScoped>
): ReturnType<typeof walkBlockScoped> {
  return withEchoScope(async () => {
    const [block, deps] = args;
    const report = (outcome: BlockOutcome): void => {
      if (!currentInputs()?.hasInputs) return;
      if (block.items.some((item) => item.kind === 'fill' && item.input)) {
        try {
          deps.blockOutcome?.({ kind: 'block-outcome', line: block.items[0].line, outcome });
        } catch {
          // Diagnostics cannot change the block's outcome.
        }
      }
      if (args[6]?.login) {
        try {
          deps.loginOutcome?.(outcome);
        } catch {
          // Diagnostics cannot change login recovery.
        }
      }
    };
    // The walk's sequence is kept here too, so a failure after an unverified draw can name it.
    const sequence = (args[5] ??= { observation: 0 });
    try {
      const reads = sendLedger()?.reads;
      const walked = reads ? reads.block(() => walkBlockScoped(...args)) : walkBlockScoped(...args);
      const outcome = afterUnverifiedDraw(await walked, sequence);
      report(outcome.refusal ? 'refused' : outcome.block.outcome);
      return outcome;
    } catch (error) {
      if (error instanceof InputPrivacyRefusal) report('refused');
      else if (args[6]?.origin === 'plan' && !isAbort(error) && mockWorldLost()) {
        const outcome = sequence.refuseActive?.(mockRefusal(MOCK_SCENARIO_LOST));
        if (outcome) return outcome;
      }
      throw error;
    }
  });
}

// The quotes of each authored line. Under inherited history these alone may leave as a selector: any other
// identifier came from the app and may hold private text the source run learned. Read from the line, not the target,
// because replay and a saved login block put a stored identity in the target.
const AUTHORED_QUOTE = /"([^"]+)"|“([^”]+)”/gu;
const foldApostrophes = (text: string): string => text.replace(/[‘’]/gu, "'");

// A reason as every record of the run shows it: app text framed and masked, or replaced by why it is withheld.
const renderForRun = (reason: Reason, privacy: ObservedPrivacy): string =>
  renderReason(
    reason,
    (text) => privacy.redact(text),
    privacy.runTextWithheld() ??
      (currentInputs()?.hasStrictInputs ? INPUT_SCREEN_TEXT_WITHHELD : undefined),
  );

const promptTitle = (screen: Screen): string | undefined =>
  screen.elements.find((element) => nativeTypeOf(element) === 'Alert')?.label;

// The control of the iOS system prompt in front that a read resolved. The app's own controls stay in that read as
// off-screen React elements, and they are no part of the prompt.
const chosenPromptControl = (screen: Screen, resolution: Resolution): Element | undefined =>
  screen.front === 'dialog' && 'ref' in resolution && !resolution.ref.startsWith('react:')
    ? resolution.element
    : undefined;

// iOS writes its prompt buttons with a curly apostrophe, which a plan may type straight. The step, quoting the one
// prompt button whose label differs from its quote only in that; the runner then taps the label as shown.
function asPromptSpells(
  item: Item & { kind: 'press' | 'fill' },
  screen: Screen,
  platform: WalkerDeps['platform'],
): (Item & { kind: 'press' }) | undefined {
  const { quoted, exact } = item.target;
  if (
    platform !== 'ios' ||
    item.kind !== 'press' ||
    quoted === undefined ||
    exact !== undefined ||
    screen.front !== 'dialog'
  )
    return undefined;
  const labels = screen.elements.flatMap(({ ref, kind, label }) =>
    kind === 'button' &&
    !ref.startsWith('react:') &&
    label !== undefined &&
    foldApostrophes(label) === foldApostrophes(quoted)
      ? [label]
      : [],
  );
  return labels.length === 1
    ? { ...item, target: { ...item.target, quoted: labels[0] } }
    : undefined;
}

// The runner's refusals that tapped nothing and that a fresh read of the same prompt can settle.
const PROMPT_REREAD =
  /^(?:SYSTEM_ALERT_NOT_FOUND|SYSTEM_ALERT_BUTTON_NOT_FOUND|SYSTEM_ALERT_CHANGED):/;

function planLiterals(blocks: readonly Block[]): ReadonlySet<string> {
  return new Set(
    blocks.flatMap((block) =>
      block.items.flatMap((item) =>
        // A link is no identity of the app, and it can carry a token.
        item.kind === 'link'
          ? []
          : [...planLineBody(item.raw).matchAll(AUTHORED_QUOTE)].map(
              (match) => match[1] ?? match[2]!,
            ),
      ),
    ),
  );
}

// The identities a block's targets name beyond its authored quotes: replay and a saved login block act on stored
// ones. A patched save may write them back to the block file they came from, but they never count as the plan's words.
function storedIdentities(block: Block): string[] {
  const literals = planLiterals([block]);
  return block.items.flatMap((item) =>
    [
      'target' in item ? item.target?.quoted : undefined,
      'until' in item ? item.until?.quoted : undefined,
      item.stored?.id ?? item.stored?.text,
    ].filter((quoted): quoted is string => quoted !== undefined && !literals.has(quoted)),
  );
}

// check --pace waits before these.
const PACED_STEPS: ReadonlySet<Item['kind']> = new Set([
  'press',
  'scroll',
  'back',
  'dialog',
  'link',
]);
// A pass of one of these starts the pace time; the added ones change little on screen and never wait.
const ACTING_STEPS: ReadonlySet<Item['kind']> = new Set([
  ...PACED_STEPS,
  'fill',
  'keyboard-enter',
  'keyboard-hide',
  'draw',
]);

// A pass of one of these restarts the pace time once an action has passed.
const WAITING_STEPS: ReadonlySet<Item['kind']> = new Set(['wait', 'app-restart']);

async function walkBlockScoped(
  block: Block,
  deps: WalkerDeps,
  shotIndex = 0,
  typed: string[] = [],
  privacy = new ObservedPrivacy(typed),
  sequence: WalkSequence = { observation: 0 },
  opts: WalkOptions = {},
  operations = new Map<number, number>(),
): Promise<WalkOutcome> {
  const history = sendLedger();
  const replay = opts.mode === 'replay';
  // The plan's own steps, saved blocks included; a login replay and every recovery walk are not.
  const planWalk = !opts.login && opts.recover !== false;
  const policy = deps.interaction ?? FULL_INTERACTION;
  const navigating = policy.mode === 'navigation-only';
  // A loss of the app's process or a listed text during a support walk belongs to the plan item that triggered it, not
  // to the support row: a saved login's rows restart at 1. Before the plan's first item there is no such line.
  const lossLine = (): number | undefined =>
    opts.recover !== false ? line : sequence.planItem?.line;
  const secretFill = (
    item: { input?: string; sensitivity?: 'non-secret'; line: number },
    element?: Element,
  ): boolean => {
    if (item.input === undefined) return false;
    const cause = element && privateInputCause(element);
    // A declared TEST-PII value may be shown; only a secure field makes its target private.
    const privateTarget =
      cause === 'secure-field' || (cause !== undefined && item.sensitivity !== 'non-secret');
    const privateValue =
      currentInputs()?.protectFill(item.input, privateTarget) ?? item.sensitivity !== 'non-secret';
    if (cause)
      try {
        deps.fillPrivacy?.({ kind: 'fill-privacy', line: item.line, cause, privateValue });
      } catch {
        // Diagnostics cannot change Fill privacy.
      }
    return privateValue;
  };
  // A TEST-PII value that cannot be read back is still publishable test data unless its field is secure;
  // a secure React binding the snapshot cannot see promotes the Fill through onPrivateInput before typing.
  const shownTestPii = (
    item: { input?: string; sensitivity?: 'non-secret' },
    element: Element | undefined,
    privateValue: boolean,
  ): boolean =>
    item.input !== undefined &&
    item.sensitivity === 'non-secret' &&
    !privateValue &&
    (element === undefined || privateInputCause(element) !== 'secure-field');
  const rows: WalkRow[] = opts.rows ?? [];
  const reactGaps = new Map<number, NonNullable<LedgerRow['reactCoverage']>>();
  let reactConnections: NonNullable<LedgerRow['reactConnections']> = [];
  const privateFills: number[] = [];
  const promoteFill = (item: Item & { kind: 'fill' }, identifier?: string): void => {
    privacy.observePrivateFill(fillText(item));
    recordMediaLatch(privacy, sequence, deps, item.line);
    if (item.input !== undefined) {
      currentInputs()?.protectFill(item.input, true);
      currentInputs()?.expectEcho(identifier, item.input);
    } else if (!privateFills.includes(item.line)) privateFills.push(item.line);
  };
  for (const item of block.items)
    if (item.kind === 'fill' && !typed.includes(fillText(item))) typed.push(fillText(item));
  const unreadSecure = (): boolean => privacy.screenWithholdCause === 'unread-secure';
  const judge = guardedJudge(deps.judge ?? unavailableJudge, unreadSecure);
  let resolvedBy: LedgerRow['resolvedBy'] = 'exact';
  let cached:
    | {
        item: Item;
        observation: Observation;
        decision?: ScreenDecision;
        needsLabelProvenance?: true;
      }
    | undefined;
  let latest: Screen = { elements: [], visibleText: [], front: 'app' };
  let pressBase: Screen | undefined;
  let frontOp: AndroidFrontOperation | undefined = opts.frontOperation;
  let frontBase: Screen | undefined;
  let frontCut = false;
  const frontRecovered = new Set<Item>();
  const scoped = <T>(run: () => T): T => (frontOp ? androidFrontScope(frontOp, run) : run());
  let pressAct: ActResult | undefined;
  let pressMayHaveActed = false;
  // The iOS system prompt whose button this item first chose, and the first reply that tapped nothing. From then on
  // the item presses that button through the runner's proof or fails: no later read may send an ordinary press.
  let promptPress: { title?: string; label: string; refusal?: string } | undefined;
  // The item's own Tap or dialog answer may have reached the app; a scroll that only cleared its target has not.
  let actionSent = false;
  let pressReadbackStarted = false;
  let pressOutcomeRead = false;
  let pressSelector: Selector | undefined;
  let pressNeedsReadback = false;
  let activeItem: Item | undefined;
  // The process every capture must belong to: the run's own guard, or one a link line sets for itself.
  let processGuard = deps.appProcess;
  const lineSent = (planLine: number): boolean =>
    sequence.planItem?.line === planLine && (sequence.stepSends ?? 0) > sequence.planItem.sends;
  const refuseItem = (item: Item, cause: RefusalCause): NonNullable<WalkOutcome['refusal']> => {
    const { code, message, remedy } = cause;
    const refusal = { code, message, ...(remedy && isMockWalk() ? { remedy } : {}) };
    if (opts.origin !== 'plan' || activeItem !== item || item.line <= 0) return refusal;
    return {
      ...refusal,
      refusedPlanLine: item.line,
      ...(lineSent(item.line) ? { refusedLineSent: true } : {}),
    };
  };
  let postActionTried = false;
  let postActionShot: string | undefined;
  let postActionObservation: Observation | undefined;
  let postActionDevError: LedgerRow['devError'];
  let pressDispatch: PressRecord | undefined;
  let line = 0;
  let currentAttempt = 1;
  let mutationStarted = false;
  // The sequence's dispatch count when the current item started: a nested recovery walk that sent
  // anything has moved it on, even before this item's own `mutationStarted` is set.
  let itemAuthorizations = 0;
  // The dispatch count when the item started; a front-recovery restart never moves it.
  let itemStartAuthorizations = 0;
  // The Fill ladder rung of the current item's last fill dispatch, and when the item began.
  let fillMethod: FillMethod | undefined;
  let fillMismatch: EntryMismatch | undefined;
  let keyboardCleared: LedgerRow['keyboardCleared'];
  let firstTouchTaken = false;
  let fillHandlerAttempted = false;
  let fillHandlerRefused = false;
  let itemStartedAt = 0;
  let itemDeadline: number | undefined;
  let stepDispatched = false;
  // Whether the current item ever authorized an action of its own; unlike stepDispatched, a login replay keeps it.
  let itemDispatched = false;
  // The current item's absent-target allowance, from when it was spent (afterTap: the passed line that armed it;
  // none: launch); its measured poll; preparation resets its captures saw.
  let launchWait: LaunchWait | undefined;
  // A saved Android first Tap whose stored selector missed on the launch screen took the launch allowance for that
  // selector alone (AI-867). Absent means stock behavior. From then on the item keeps the original deadline, waits
  // only for its stored target, and every exit of the item is final (no re-walk, repair, recovery or runner
  // restart). Only a change of item clears it, or that wait ending on the login screen before anything was sent,
  // which hands the item to its plan line as a login screen on the first read does. lastAdmitted is this item's
  // newest admitted read, evidence only.
  // pressAuthorized latches at the item's one planned Tap authorization, whether or not input then landed: no
  // dispatch context of the item may authorize another gesture after it.
  let consumed:
    | {
        item: Item;
        lastAdmitted: Observation;
        pressAuthorized: boolean;
      }
    | undefined;
  const consumedBy = (item: Item) => (consumed?.item === item ? consumed : undefined);
  let implicitWaitMs: number | undefined;
  let preparationResets: number | undefined;
  // A quoted wait's one layout read and one scroll, which a recovery retry does not refund.
  let enrichment: { at: number; budget: number; waited?: number } | undefined;
  let waitAttempt: 'scroll' | 'none' = 'none';
  let latestObservation = 0;
  let itemObservationStart = 0;
  // When each screen was captured, and the observation the last device action was dispatched on.
  const captured = new WeakMap<Screen, { at: number; id: number; overlayHits?: OverlayHits }>();
  // The newest observation that passed admission, recovery's captures included.
  let newest: Screen | undefined;
  // The newest admitted observation of the current line only; `newest` outlives the line.
  let lineRead: Observation | undefined;
  // The admitted read a terminal literal miss may explain. Cleared before each acquisition.
  let literalReportRead: Screen | undefined;
  // The current item's reads of an Android list that a view may lie over.
  let coverLook: CoverLook<Observation> | undefined;
  // A quoted iOS Tap whose text is hidden from accessibility may press its proven button once per
  // line: `element` authorizes presses until the runner executes one, then it is gone for good.
  // Without a test id (`id`) the button is unnamed: it is proven afresh on a presence read before each
  // press, and `frame` names it.
  let hiddenTried = false;
  let hiddenTap:
    | {
        id?: string;
        element?: Element;
        act?: ActResult;
        unbound?: true;
        frame?: string;
        // The step's one scroll was sent; it survives outer retries.
        scrolled?: true;
      }
    | undefined;
  const unnamedArmed = (): boolean => !!hiddenTap?.element && hiddenTap.id === undefined;
  const hiddenButton = (tap: NonNullable<typeof hiddenTap>): string =>
    tap.id !== undefined ? `button ${buttonId(tap.id, privacy)}` : `unnamed button at ${tap.frame}`;
  let dispatchedOn = 0;
  let recoveries = 0;
  let metadataOnly = false;
  // The capture stage last started, which a capture cut off at a wait deadline was in.
  let captureStage: string | undefined;
  // Every screen the walk itself reads goes through here: one that does not could show a listed text and leave the clip
  // public. Snapshots outside such a read, or thrown away inside one, are checked where the runner's reply arrives.
  const watched = async (read: () => Promise<Screen>): Promise<Screen> => {
    let screen: Screen;
    try {
      screen = await read();
    } catch (error) {
      privacy.watchFailedRead(lossLine() ?? line);
      throw error;
    }
    privacy.watchRead(screen, lossLine() ?? line);
    return screen;
  };
  const captureScreen: WalkerDeps['captureScreen'] = async (options) => {
    const screen = await watched(() => scoped(() => deps.captureScreen(options)));
    const react = screen.reactConnection ?? screen.captureCoverage?.react;
    if ((react === 'lost' || react === 'reconnected') && reactConnections.at(-1) !== react)
      reactConnections.push(react);
    if (react && react !== 'complete') {
      const prior = reactGaps.get(line);
      if (!prior || REACT_GAPS.indexOf(react) > REACT_GAPS.indexOf(prior))
        reactGaps.set(line, react);
    }
    return screen;
  };
  // The interruption a step's first decline answered; null once no further recovery is allowed.
  const recovered = new Map<Item, string | null>();
  // What recovery hid or dismissed for an item, oldest first. Unlike `recovered` it tells a look that found
  // nothing from a spent limit.
  const handledFor = new Map<Item, string[]>();
  // Items whose wait ended on the login screen. Only from then on may a login start despite an earlier recovery:
  // before that, a login screen that flashes by after a declined prompt would be signed in to.
  const loginSeen = new Set<Item>();
  // At most one login per item, whether it began on the first look or after a wait.
  const loginsBegun = new Set<Item>();
  // The last admitted read of the current attempt's wait, set only when that wait ran out without its target.
  let waitEnd: Screen | undefined;
  const loginShows = (screen: Screen | undefined): boolean =>
    deps.login !== undefined &&
    deps.hideDevMenu !== undefined &&
    opts.recover !== false &&
    !opts.login &&
    !deps.readOnly &&
    !navigating &&
    screen?.front === 'app' &&
    loginWall(screen, deps.login.marker);
  const clearFront = (front: Screen['front']): string =>
    clearFrontStep(front, !deps.readOnly && !navigating);
  const loginNeverBegan = (item: Item, screen: Screen): string =>
    !loginsBegun.has(item) && (loginSeen.has(item) || loginShows(screen))
      ? `; ${LOGIN_NEVER_BEGAN}`
      : '';
  const stepBudgets = (sequence.stepBudgets ??= new Map());
  const namedCovers = (sequence.namedCovers ??= new Map());
  const metric = (
    stage: TimingEvent['stage'],
    observation?: Observation,
    extra: Partial<TimingEvent> = {},
  ): void => {
    if (!deps.timing) return;
    const at = deps.now();
    observeTiming(deps.timing, {
      stage,
      edge: 'point',
      outcome: 'ok',
      at,
      line,
      observation: observation?.id ?? latestObservation,
      ...(observation
        ? { useMs: at - observation.timing.completedAt, ageMs: at - observation.timing.startedAt }
        : {}),
      ...extra,
    });
  };
  // Where the process guard holds the walk's process, it alone records the change, at the first unproven line.
  const appProcessLost = (signal: 'app-process-changed' | 'app-process-gone'): void => {
    if (deps.processGuard?.lost()) return;
    markContinuity(sequence, { signal, line: lossLine() });
  };
  const stepEnd = (until = Infinity): number =>
    Math.min(until, itemDeadline ?? Infinity, deps.walkDeadlineMs ?? Infinity);
  const assertNotCancelled = (): void => {
    cancellationSignal();
    if (deps.cancelled?.()) throw new QaDispatchError('RUN_CANCELLED');
  };
  const assertActive = (): void => {
    assertNotCancelled();
    if (mockWorldLost()) throw new QaDispatchError(MOCK_SCENARIO_LOST);
  };
  const pause = async (ms: number): Promise<void> => {
    assertActive();
    await deps.sleep(ms);
    assertActive();
  };
  const captureOnce = async (
    step?: Exclude<Item, { kind: 'check' }>,
    assertion = false,
    recovery = false,
    purpose:
      | 'resolve'
      | 'provenance'
      | 'modal'
      | 'every-view'
      | 'drawn-text'
      | 'text-paint' = 'resolve',
    until?: number,
    startPressGuardRead?: () => void,
    droppedReread = false,
    absent?: string,
  ): Promise<Observation> => {
    assertActive();
    literalReportRead = undefined;
    cached = undefined;
    captureStage = undefined;
    const target =
      step && ('target' in step ? step.target : step.kind === 'scroll' ? step.until : undefined);
    const requirePresence = assertion || (!!target && target.quoted === undefined);
    const platformPresence =
      requirePresence || purpose === 'provenance' || (step?.kind === 'press' && unnamedArmed());
    const startedAt = deps.now();
    let readStartedAt = startedAt;
    if (until !== undefined && startedAt >= until) throw new CaptureDeadline();
    const id = ++sequence.observation;
    latestObservation = id;
    const captureLine = line;
    const timingObserver: TimingObserver | undefined = deps.timing
      ? (event) => {
          if (event.edge === 'start') captureStage = event.stage;
          if (
            event.stage === 'native-preparation' &&
            event.edge === 'point' &&
            event.resets !== undefined
          )
            preparationResets = (preparationResets ?? 0) + event.resets;
          observeTiming(deps.timing, { ...event, line: captureLine, observation: id });
        }
      : undefined;
    observeTiming(timingObserver, {
      stage: 'capture',
      edge: 'start',
      outcome: 'ok',
      at: startedAt,
      presence: Number(platformPresence),
    });
    let admitted = false;
    // A capture that admission rejects leaves no older read of the line to speak for it.
    lineRead = undefined;
    try {
      try {
        const deadline =
          step?.kind === 'wait' && purpose !== 'text-paint' ? itemDeadline : undefined;
        let incomplete: NativeSnapshotIncomplete | undefined;
        let reads = 0;
        while (true) {
          assertActive();
          if (incomplete && deadline !== undefined && deps.now() >= deadline)
            throw incomplete.withReads(reads, deps.now() - startedAt);
          try {
            if (reads++ > 0) readStartedAt = deps.now();
            startPressGuardRead?.();
            history?.deadline('read', until, {
              observation: id,
              subread: reads,
              startedAt: readStartedAt,
            });
            const read = () =>
              captureScreen({
                observation: id,
                ...(startPressGuardRead ? { pressGuardRead: true } : {}),
                ...(platformPresence ? { platformPresence: true } : {}),
                ...(purpose === 'modal' || purpose === 'drawn-text' ? { typography: true } : {}),
                ...(purpose === 'every-view' ? { everyView: true } : {}),
                ...(absent === undefined ? {} : { absent }),
                ...(purpose === 'text-paint' ? { textPaint: true } : {}),
                ...(timingObserver ? { timing: timingObserver } : {}),
                ...(until === undefined ? {} : { budgetMs: Math.max(0, until - readStartedAt) }),
                ...(droppedReread ? { droppedReread: true } : {}),
              });
            latest = await (history && reads === 1
              ? history.reads.capture('after-press', read)
              : read());
            break;
          } catch (error) {
            if (error instanceof CaptureDeadline && incomplete)
              throw incomplete.withReads(reads, deps.now() - startedAt);
            if (!(error instanceof NativeSnapshotIncomplete) || deadline === undefined) throw error;
            incomplete = new NativeSnapshotIncomplete(error.nodes, error.causes);
            sequence.captureUnknown = true;
            await pause(Math.min(WAIT_POLL_MS, Math.max(0, deadline - deps.now())));
          }
        }
        // Stamped at the capture's start until admission records its completion.
        captured.set(latest, { at: readStartedAt, id });
      } catch (error) {
        if (isAbort(error)) throw error;
        if (error instanceof AppProcessGoneError) throw processChanged();
        if ((await deps.processGuard?.check(stepEnd(until))) === 'changed') throw processChanged();
        // The runner refuses to read an app that is no longer in front, so a kept app that died fails the capture
        // before the guard below reads its pid; an unchanged or unreadable pid leaves the capture's own error.
        const kept = processGuard;
        if (kept?.read && kept.expected !== undefined) {
          const observed = await kept.read().catch((readError: unknown) => {
            if (isAbort(readError)) throw readError;
            return kept.expected;
          });
          if (observed !== kept.expected) throw processChanged();
        }
        throw error;
      }
      if (
        latest.front === 'picker' ||
        latest.front === 'dev-fab' ||
        latest.front === 'dev-menu' ||
        latest.front === 'dev-redbox'
      )
        markContinuity(sequence, { signal: 'dev-overlay', line, detail: { front: latest.front } });
      const privacyStarted = deps.timing ? deps.now() : 0;
      privacy.observe(latest);
      recordMediaLatch(privacy, sequence, deps, line);
      // The read itself can bring the secure field or typed value that forbids its picture.
      if (pictureWithheld()) dropPaint(latest);
      // The read beside the capture is not the screen's age: a slow one must not expire a good screen.
      const capturedAt = deps.processGuard ? deps.now() : undefined;
      if ((await deps.processGuard?.check(stepEnd(until))) === 'changed') throw processChanged();
      const askedMs = capturedAt === undefined ? 0 : deps.now() - capturedAt;
      guardAppProcess(
        processGuard,
        processGuard?.read ? await readAppProcess(processGuard.read) : latest.appProcessIdentifier,
      );
      // A natively identified overlay gets its bounded dismissal; React's error flag alone still fails.
      if (latest.renderError && latest.front !== 'dev-redbox') throw new RenderError();
      // The overlay is never read as the app: recovery dismisses it, or the step refuses.
      if (latest.front === 'dev-redbox' && !recovery) {
        const cause: DevErrorRefusal =
          mutationStarted || sequence.devOverlayAccepted ? 'ACTION_UNCERTAIN' : 'NO_SAFE_DISMISS';
        if (!mutationStarted || !postActionEligible(activeItem, latest))
          throw new ResolutionError({
            refuse: `DEV_REDBOX_${cause}`,
            reason: sequence.devOverlayAccepted ? DEV_ERROR_RECURRENCE : DEV_ERROR_REFUSALS[cause],
          });
      }
      if (deps.timing)
        observeTiming(timingObserver, {
          stage: 'privacy-history',
          edge: 'point',
          outcome: 'ok',
          at: deps.now(),
          ms: deps.now() - privacyStarted,
        });
      assertActive();
      if (until !== undefined && (capturedAt ?? deps.now()) >= until) throw new CaptureDeadline();
      const timing = admitObservation(readStartedAt, capturedAt ?? deps.now());
      if (timing) captured.set(latest, { at: timing.completedAt, id });
      if (!timing)
        throw new ResolutionError({
          refuse: 'SCREEN_EVIDENCE_INCOMPLETE',
          reason: 'ACQUISITION_EXPIRED',
        });
      // Raw acquisition and semantic projection have different completeness requirements.
      if (
        (step || assertion) &&
        (latest.captureCoverage?.native ?? latest.coverage?.native) !== 'complete'
      )
        throw new ResolutionError({
          refuse: 'SCREEN_EVIDENCE_INCOMPLETE',
          reason: 'NATIVE_ACQUISITION_UNUSABLE',
        });
      if (requirePresence && latest.front === 'dialog' && !recovery && !pressOutcomeRead)
        throw new ResolutionError({
          refuse: 'SYSTEM_DIALOG_INTERRUPTED',
          reason: 'a system dialog is in front of the step target',
        });
      if (platformPresence && latest.front !== 'dialog' && latest.coverage?.native !== 'complete')
        throw new ResolutionError({
          refuse: 'SCREEN_EVIDENCE_INCOMPLETE',
          reason: 'NATIVE_PRESENCE_UNUSABLE',
        });
      admitted = true;
      newest = latest;
      // Noted on arrival: a look for a cover may replace a read before the Wait judges it.
      if (step?.kind === 'wait') seePartial(step, latest);
      // Not every read is one a step decides on, and any of them can tell that a view hid the words of an early reading.
      if (sequence.seenAfterTap) sightingOn(sequence.seenAfterTap.item, latest);
      const observation = {
        screen: latest,
        timing,
        id,
        platformPresence,
        ...(askedMs ? { askedMs } : {}),
      };
      if (consumed && step === consumed.item) consumed.lastAdmitted = observation;
      lineRead = observation;
      literalReportRead = latest;
      metadataOnly = false;
      if (!startPressGuardRead) emitCaptureDiagnostics(latest);
      return latest.front === 'dev-redbox' && !recovery
        ? await postActionOverlay(activeItem!, observation, until)
        : observation;
    } catch (error) {
      if (isAbort(error)) throw error;
      if (
        latest.front === 'dev-redbox' &&
        !recovery &&
        mutationStarted &&
        !postActionTried &&
        (error instanceof CaptureDeadline ||
          (error instanceof ResolutionError && error.code === 'SCREEN_EVIDENCE_INCOMPLETE'))
      )
        throw new ResolutionError({
          refuse: 'DEV_REDBOX_ACTION_UNCERTAIN',
          reason: DEV_ERROR_REFUSALS.ACTION_UNCERTAIN,
        });
      if (error instanceof ResolutionError && error.code === 'APP_PROCESS_CHANGED')
        appProcessLost('app-process-changed');
      throw error;
    } finally {
      if (deps.timing) {
        const at = deps.now();
        observeTiming(timingObserver, {
          stage: 'capture',
          edge: 'end',
          outcome: admitted ? 'ok' : 'failed',
          at,
          ms: at - startedAt,
          presence: Number(platformPresence),
        });
      }
    }
  };
  // Keep the run's privacy observation intact; only fixed presence facts cross into the assertion.
  const readField = async (testID: string, until: number): Promise<FieldView> => {
    const read = await captureOnce(undefined, false, false, 'resolve', until);
    const view = fieldView(read.screen, testID, deps.platform);
    const verdict = fieldPresence(view);
    if (verdict.verdict !== 'unsure' || verdict.gap !== 'covered') return view;
    const listed = await everyViewRead({ quoted: testID, phrase: testID }, read, until);
    const shown = listed && fieldView(listed.screen, testID, deps.platform);
    return shown && fieldPresence(shown).verdict === 'present' ? shown : view;
  };
  // One more read that lists every view, for a target an ordinary read cannot show to be uncovered: right above the
  // iOS keyboard. It answers only when it shows the target; otherwise the ordinary read stands and its polls go on.
  const everyViewRead = async (
    target: Target,
    { screen, overlayHits }: Observation,
    until: number,
  ): Promise<Observation | undefined> => {
    if (screen.everyView || !everyViewMayShow(target, screen, overlayHits)) return undefined;
    const listed = await listEveryView(until);
    return listed && everyViewMayShow(target, listed.screen) ? listed : undefined;
  };
  // The step goes on without an optional read that came late or incomplete. [seen] tells a list that iOS cut short.
  const optionalRead = async (
    item: Exclude<Item, { kind: 'check' }> | undefined,
    purpose: 'every-view' | 'provenance',
    until?: number,
    seen?: { cut?: boolean },
  ): Promise<Observation | undefined> => {
    try {
      return await captureOnce(item, false, false, purpose, until);
    } catch (error) {
      if (error instanceof NativeSnapshotIncomplete) {
        if (seen) seen.cut = error.causes.includes('truncated');
        // Nothing proves a private input was not on screen.
        sequence.captureUnknown = true;
        return undefined;
      }
      if (
        error instanceof CaptureDeadline ||
        (error instanceof ResolutionError && error.code === 'SCREEN_EVIDENCE_INCOMPLETE')
      )
        return undefined;
      throw error;
    }
  };
  // No item: a wait's own capture would read an incomplete list again and again until its deadline.
  const listEveryView = (until?: number, seen?: { cut?: boolean }) =>
    optionalRead(undefined, 'every-view', until, seen);
  // The one bounded platform-presence recapture before a scroll, for evidence an ordinary capture cannot
  // carry; a late or incomplete read returns nothing, so the cover stays unproven rather than refusing.
  const presenceRecapture = (
    item: Exclude<Item, { kind: 'check' }>,
    until?: number,
  ): Promise<Observation | undefined> => optionalRead(item, 'provenance', until);
  const enrichLabelProvenance = async (
    observation: Observation,
    step?: Exclude<Item, { kind: 'check' }>,
    until = Infinity,
  ): Promise<Observation> => {
    if (!step || step.kind !== 'press' || !targetNeedsPresence(step, observation.screen))
      return observation;
    const refs = exactIdentities(observation.screen, step.target, 'press')
      .map(({ element }) => element.ref)
      .filter((ref) => !ref.startsWith('react:'));
    const deadline = observationDeadline(observation.timing, until);
    if (deps.now() >= deadline) throw new CaptureDeadline();
    metadataOnly = true;
    let provenance: LabelProvenance[] | undefined;
    let provenanceDiagnostic = {
      ...unavailableProvenance('adapter-unavailable'),
      requested: false,
    };
    const report: ProvenanceReporter = (event) => {
      const clean = cleanProvenanceReadDiagnostic(event);
      if (clean) provenanceDiagnostic = clean;
    };
    const provenanceTimeout = new Error('candidate-provenance-deadline');
    try {
      provenance = await withDeadline(
        performance.now() + Math.max(0, deadline - deps.now()),
        provenanceTimeout,
        async () => {
          if (!deps.readLabelProvenance) return undefined;
          provenanceDiagnostic = unavailableProvenance();
          // Leave time for the native timeout diagnostic to reach the walker.
          return scoped(() => deps.readLabelProvenance!(refs, deadline - 1_500, report));
        },
      );
    } catch (error) {
      if (isAbort(error)) throw error;
      if (error instanceof AppProcessGoneError) throw processChanged();
      if (provenanceDiagnostic.outcome === 'unavailable')
        provenanceDiagnostic.outcome = error === provenanceTimeout ? 'deadline' : 'read-failed';
      if (error === provenanceTimeout) provenanceDiagnostic.deadlineExpired = true;
    }
    assertActive();
    if (deps.now() >= deadline) {
      provenanceDiagnostic.deadlineExpired = true;
      if (['available', 'unavailable'].includes(provenanceDiagnostic.outcome))
        provenanceDiagnostic.outcome = 'deadline';
    }
    const provenanceAdmitted =
      deps.now() < deadline && applyLabelProvenance(observation.screen, refs, provenance);
    if (provenanceAdmitted) provenanceDiagnostic.outcome = 'available';
    const containment =
      !provenanceAdmitted &&
      provenance === undefined &&
      deps.now() < deadline &&
      provenanceDiagnostic.outcome === 'deadline-clean' &&
      provenanceDiagnostic.deadlineExpired === true &&
      provenanceDiagnostic.differedFields.length === 0 &&
      provenanceDiagnostic.directLabelIndices !== undefined &&
      applyContainmentFallback(
        observation.screen,
        step.target,
        provenanceDiagnostic.directLabelIndices,
      );
    try {
      deps.labelProvenanceDiagnostic?.({
        kind: 'label-provenance',
        line: step.line,
        ...provenanceDiagnostic,
        ...(containment ? { resolvedBy: 'containment' as const } : {}),
      });
    } catch {
      /* Diagnostics cannot change admission. */
    }
    if (!provenanceAdmitted && !containment)
      throw new ResolutionError({
        refuse: 'TARGET_AMBIGUOUS',
        reason: 'candidate label provenance was unavailable within the observation budget',
      });
    return observation;
  };
  const capture = async (
    step?: Exclude<Item, { kind: 'check' }>,
    assertion = false,
    recovery = false,
  ): Promise<Observation> =>
    enrichLabelProvenance(await captureOnce(step, assertion, recovery), step);
  const diagnostic = (
    item: Item,
    observation: Observation,
    stage: WalkerTimingDiagnostic['stage'],
    code: WalkerTimingDiagnostic['code'],
    authorizations?: number,
    visibilityBlocker?: VisibilityBlockerDiagnostic,
    refusalDiagnostic?: QaDispatchDiagnostic,
    clearanceDiagnostic?: WalkerTimingDiagnostic['clearanceDiagnostic'],
    dispatch?: Pick<WalkerTimingDiagnostic, 'action' | 'ok' | 'nativeMutation' | 'resultCode'>,
  ): void => {
    try {
      const at = deps.now();
      deps.diagnostic?.({
        line: item.line,
        stage,
        code,
        at,
        acquisitionMs: observation.timing.completedAt - observation.timing.startedAt,
        observationAgeMs: at - observation.timing.startedAt,
        ...(authorizations === undefined ? {} : { authorizations }),
        ...(visibilityBlocker || clearanceDiagnostic ? { observation: observation.id } : {}),
        ...(visibilityBlocker ? { visibilityBlocker } : {}),
        ...(refusalDiagnostic ? { refusalDiagnostic } : {}),
        ...(clearanceDiagnostic ? { clearanceDiagnostic } : {}),
        ...dispatch,
      });
    } catch (error) {
      if (isAbort(error)) throw error;
      // Diagnostics cannot change a decision or dispatch outcome.
    }
  };
  // Native frames prove rest before dispatching on a scrolled target's centre.
  const settledCapture = async (item: Exclude<Item, { kind: 'check' }>): Promise<Observation> => {
    const geometry = (screen: Screen): number[][] =>
      screen.elements.flatMap((e) => {
        const frame = elementFrame(e);
        return frame ? [[frame.x, frame.y, frame.width, frame.height]] : [];
      });
    let observation = await capture(item);
    for (let readback = 0; readback < SCROLL_SETTLE_READBACKS; readback += 1) {
      usable(observation, item);
      const next = await capture(item);
      const before = geometry(observation.screen);
      const after = geometry(next.screen);
      if (deps.timing) {
        const previousFrames = new Set(before.map((frame) => frame.join(',')));
        const currentFrames = new Set(after.map((frame) => frame.join(',')));
        const moved =
          [...previousFrames].filter((frame) => !currentFrames.has(frame)).length +
          [...currentFrames].filter((frame) => !previousFrames.has(frame)).length;
        const maxDelta = observation.screen.elements.reduce((max, element) => {
          const previousMatches = observation.screen.elements.filter((candidate) =>
            sameIdentity(candidate, element),
          );
          if (previousMatches.length !== 1) return max;
          const previous = elementFrame(element);
          const matches = next.screen.elements.filter((candidate) =>
            sameIdentity(candidate, element),
          );
          const current = matches.length === 1 ? elementFrame(matches[0]) : undefined;
          return previous && current ? Math.max(max, Math.abs(current.y - previous.y)) : max;
        }, 0);
        metric('settle-readback', next, { moved, maxDelta });
      }
      if (JSON.stringify(after) === JSON.stringify(before)) {
        sequence.momentum = false;
        return next;
      }
      observation = next;
    }
    throw new ResolutionError({
      refuse: 'SCROLL_UNSETTLED',
      reason: 'the target stayed off screen after one scroll: its frame did not settle',
    });
  };
  const pixelScale = (screen: Screen): PixelScale | undefined => {
    const root = applicationFrame(screen);
    return screen.pointScale !== undefined
      ? Number.isFinite(screen.pointScale) && screen.pointScale > 0
        ? screen.pointScale
        : undefined
      : root && root.width > 0 && root.height > 0
        ? { width: root.width, height: root.height }
        : undefined;
  };
  const pixelTarget = (screen: Screen, target: Element) => {
    const matches = screen.elements.filter((element) => sameIdentity(element, target));
    const scale = pixelScale(screen);
    if (screen.front !== 'app' || matches.length !== 1 || scale === undefined) return undefined;
    const element = matches[0];
    const frame = elementFrame(element);
    if (!frame || !element.hittable || insideAlert(element) || centreCovered(element, screen))
      return undefined;
    return { target: element, frame: { ...frame }, scale };
  };
  const samePixelTarget = (
    current: ReturnType<typeof pixelTarget>,
    target: NonNullable<ReturnType<typeof pixelTarget>>,
  ): boolean =>
    !!current &&
    sameIdentity(current.target, target.target) &&
    JSON.stringify(current.scale) === JSON.stringify(target.scale) &&
    current.frame.x === target.frame.x &&
    current.frame.y === target.frame.y &&
    current.frame.width === target.frame.width &&
    current.frame.height === target.frame.height;
  // Why a read no longer holds the target the step chose.
  const movedCheckOf = (
    screen: Screen,
    target: NonNullable<ReturnType<typeof pixelTarget>>,
  ): MovedCheck => {
    if (screen.front !== 'app') return 'front-blocked';
    const matches = screen.elements.filter((element) => sameIdentity(element, target.target));
    const frame = matches.length === 1 ? elementFrame(matches[0]) : undefined;
    if (!frame) return 'missing';
    if (!sameRect(frame, target.frame)) return 'moved';
    if (insideAlert(matches[0]) || centreCovered(matches[0], screen)) return 'covered';
    return matches[0].hittable ? 'unproven' : 'not-hittable';
  };
  const pictureBar = ():
    | 'incomplete-read'
    | 'runtime-input'
    | 'screenshots-withheld'
    | undefined => {
    const inputs = currentInputs();
    if (sequence.captureUnknown === true) return 'incomplete-read';
    if (deps.videoPolicy === 'non-strict' ? inputs?.hasStrictInputs : inputs?.hasInputs)
      return 'runtime-input';
    return screenshotLatch(privacy, deps) ? 'screenshots-withheld' : undefined;
  };
  const picturesWithheld = (): boolean => pictureBar() !== undefined;
  // Why the words of the app may not be judged from a picture now, not even one that never leaves the runner.
  const pictureWithheld = (): UnjudgedReason | undefined =>
    metadataOnly || concealsScreen(latest) ? 'screenshots-withheld' : pictureBar();
  // Only a quoted target has one place on the screen that a picture can judge.
  const pictureRuleOf = (item: Item): PictureRule | undefined => {
    if (item.kind === 'check')
      return item.literal && !item.absent ? checkPictureRule(item) : undefined;
    if (item.kind === 'wait') {
      if (item.target.quoted === undefined) return undefined;
      const rule = waitPictureRule(item.target);
      const seen = seenFor(item);
      return seen ? afterTapPictureRule(rule, seen) : rule;
    }
    return item.kind === 'scroll' && item.until
      ? scrollPictureRule(item.until, item.direction)
      : undefined;
  };
  const coverLookFor = (item: Item): CoverLook<Observation> | undefined => {
    const rule = deps.platform === 'android' ? pictureRuleOf(item) : undefined;
    const step = item.kind === 'check' ? undefined : item;
    return (
      rule &&
      new CoverLook<Observation>(item.line, rule, {
        plain: (until) => captureOnce(step, false, false, 'resolve', until),
        pictured: async (until) => {
          try {
            return await captureOnce(step, false, false, 'text-paint', until);
          } catch (error) {
            if (error instanceof CaptureDeadline) return 'time';
            if (error instanceof NativeSnapshotIncomplete) sequence.captureUnknown = true;
            else if (
              !(error instanceof ResolutionError && error.code === 'SCREEN_EVIDENCE_INCOMPLETE')
            )
              throw error;
            return 'incomplete-read';
          }
        },
        withheld: pictureWithheld,
        now: deps.now,
        pause,
      })
    );
  };
  // The next read of a step that may have such a view over its list; `first` is one it already holds.
  const lookAgain = async (
    look: CoverLook<Observation>,
    until: number,
    first?: Observation,
  ): Promise<Observation> => {
    const read = await look.look(until, first);
    if (!read) throw new CaptureDeadline();
    speakFor(read);
    return read;
  };
  // A read with a picture that brought no answer leaves the read before it to speak for the line.
  const speakFor = (read: Observation): void => {
    latest = read.screen;
    lineRead = read;
    literalReportRead = read.screen;
  };
  // opened: the caller found the target on the read it holds, so that read opens the bracket around the
  // screenshot and only the closing read is taken here.
  const pixelShot = async (
    item: Exclude<Item, { kind: 'check' }>,
    target: NonNullable<ReturnType<typeof pixelTarget>>,
    opened = false,
  ): Promise<{
    stable: boolean;
    check?: MovedCheck;
    crop?: PixelCrop;
    observation?: Observation;
  }> => {
    assertActive();
    const allowed = () => !metadataOnly && !picturesWithheld();
    if (!allowed() || !deps.comparisonScreenshot) return { stable: true };
    // A consumed saved first Tap's closing read is its last evidence before the one Tap: its own fault, a stop or
    // another surface ends the item as itself, never as movement.
    const presend = opened && consumedBy(item) !== undefined;
    try {
      if (!opened) {
        const before = await captureOnce(item);
        if (!samePixelTarget(pixelTarget(before.screen, target.target), target))
          return { stable: false, check: movedCheckOf(before.screen, target) };
      }
      let bytes: Uint8Array | undefined;
      if (allowed()) {
        try {
          bytes = await deps.comparisonScreenshot();
        } catch (error) {
          if (isAbort(error)) throw error;
        }
      }
      assertActive();
      const observation = await captureOnce(item);
      if (presend) {
        assertActive();
        if (observation.screen.front !== 'app')
          throw new ResolutionError({
            refuse: 'TARGET_NOT_FOUND',
            reason: STORED_PRESEND_OTHER_SURFACE,
            missing: true,
          });
      }
      if (!samePixelTarget(pixelTarget(observation.screen, target.target), target))
        return { stable: false, check: movedCheckOf(observation.screen, target) };
      return {
        stable: true,
        observation,
        crop: bytes && allowed() ? cropPng(bytes, target.frame, target.scale) : undefined,
      };
    } catch (error) {
      if (isAbort(error)) throw error;
      if (presend) {
        assertActive();
        throw error;
      }
      if (
        postActionTried ||
        (error instanceof ResolutionError && error.code.startsWith('DEV_REDBOX_'))
      )
        throw error;
      return { stable: false, check: 'unproven' };
    }
  };
  // A consumed saved first Tap sends only on the read it holds at the send: that whole read, resolved again by the
  // ordinary replay decision, still selects the selected element by its stored selector, or the step refuses with
  // the resolver's own reason. Nothing earlier, no candidate subset and no new read decides it.
  const storedDispatchTarget = async (
    item: Item & { kind: 'press' },
    observation: Observation,
    selected: Element | undefined,
  ): Promise<{ element: Element; ref: string }> => {
    usable(observation, item);
    if (observation.screen.front !== 'app')
      throw new ResolutionError({
        refuse: 'TARGET_NOT_FOUND',
        reason: STORED_PRESEND_OTHER_SURFACE,
        missing: true,
      });
    const prepared = prepareTarget(item, observation.screen);
    if ('question' in prepared)
      throw new QaDispatchError('TARGET_MOVED_BEFORE_DISPATCH', 'missing');
    const decided = await probeDuplicates(item, observation, prepared);
    usable(observation, item);
    if ('refuse' in decided) {
      targetRows.set(item.line, {
        ...targetRows.get(item.line),
        ...(decided.collapsed ? { collapsed: decided.collapsed } : {}),
        ...(decided.candidateExclusions
          ? { candidateExclusions: decided.candidateExclusions }
          : {}),
      });
      throw new ResolutionError(decided);
    }
    if (
      !('ref' in decided) ||
      !selected ||
      decided.ref !== selected.ref ||
      decided.element !== selected ||
      !storedIdentity(decided.element, item.target)
    )
      throw new QaDispatchError('TARGET_MOVED_BEFORE_DISPATCH', 'missing');
    return { element: decided.element, ref: decided.ref };
  };
  const identityText = (target: Element): string =>
    `${target.kind} ${target.label === undefined ? 'unlabelled' : `"${target.label}"`}, ${target.testID === undefined ? 'no testID' : `testID "${target.testID}"`}`;
  // Re-prove one exact identity at the same frame across two captures.
  const settledTarget = async (
    item: Exclude<Item, { kind: 'check' }>,
    target: Element,
  ): Promise<{ observation: Observation; frame: string } | { frames: string[] }> => {
    const quoted = target.testID ?? target.label;
    const frameOf = (screen: Screen): { frame?: string; reason: string } => {
      if (quoted === undefined || (item.kind !== 'press' && item.kind !== 'fill'))
        return { reason: 'absent' };
      const matches = exactIdentities(
        screen,
        { quoted, phrase: quoted, exact: target.testID !== undefined ? 'id' : 'text' },
        item.kind,
      ).filter(({ element }) => sameIdentity(element, target) && !element.ref.startsWith('react:'));
      if (matches.length === 0) return { reason: 'absent' };
      if (matches.length > 1) return { reason: `ambiguous:${matches.length}` };
      const frame = frameKey(matches[0].element);
      return { frame, reason: frame ?? 'no-frame' };
    };
    let observation = await capture(item);
    const first = frameOf(observation.screen);
    let previous = first.frame;
    const frames = [first.reason];
    for (let readback = 0; readback < SCROLL_SETTLE_READBACKS; readback += 1) {
      usable(observation, item);
      const next = await capture(item);
      const current = frameOf(next.screen);
      frames.push(current.reason);
      if (current.frame !== undefined && current.frame === previous)
        return { observation: next, frame: current.frame };
      observation = next;
      previous = current.frame;
    }
    return { frames };
  };
  const judgedAt = (observation: Observation): number => deps.now() - (observation.askedMs ?? 0);
  const usable = (observation: Observation, item: Item, deadline = Infinity): void => {
    assertActive();
    const now = judgedAt(observation);
    if (!observationUsable(observation.timing, now, deadline)) {
      metric('expiry', observation, { outcome: 'failed' });
      const itemExpired = now >= deadline;
      diagnostic(
        item,
        observation,
        'decision',
        itemExpired ? 'ITEM_DEADLINE_EXCEEDED' : 'EVIDENCE_EXPIRED',
      );
      throw new EvidenceExpired(itemExpired);
    }
  };
  const decide = async (
    observation: Observation,
    check?: Item & { kind: 'check' },
    step?: Exclude<Item, { kind: 'check' }>,
    deadline = Infinity,
    initial?: ScreenDecision,
  ): Promise<ScreenDecision> => {
    const item = (check ?? step)!;
    usable(observation, item, deadline);
    const started = deps.timing ? deps.now() : 0;
    metric('decision', observation, {
      edge: 'start',
      line: item.line,
      ...(check && step ? { nextLine: step.line } : {}),
    });
    if (initial) metric('cache-reuse', observation, { line: item.line });
    let decision: ScreenDecision;
    let accepted = false;
    try {
      try {
        decision =
          initial ??
          (await decideScreen(
            observation.screen,
            judge,
            check,
            step,
            privacy.modelValues(),
            privacy,
            observationDeadline(observation.timing, deadline),
            deps.diagnostic !== undefined,
          ));
      } catch (error) {
        if (isAbort(error)) throw error;
        assertActive();
        if (error instanceof JevError && error.code === 'JEV_DEADLINE_EXCEEDED') {
          metric('expiry', observation, { outcome: 'failed' });
          const itemExpired = deps.now() >= deadline;
          diagnostic(
            item,
            observation,
            'decision',
            itemExpired ? 'ITEM_DEADLINE_EXCEEDED' : 'EVIDENCE_EXPIRED',
          );
          throw new EvidenceExpired(itemExpired);
        }
        throw error;
      }
      if (typeof decision.check === 'object') {
        assertActive();
        if (decision.check.diagnostic)
          diagnostic(
            item,
            observation,
            'decision',
            'SCREEN_EVIDENCE_INCOMPLETE',
            undefined,
            decision.check.diagnostic,
          );
        throw new ResolutionError(decision.check);
      }
      if (decision.target && 'refuse' in decision.target && decision.target.diagnostic)
        diagnostic(
          item,
          observation,
          'decision',
          'SCREEN_EVIDENCE_INCOMPLETE',
          undefined,
          decision.target.diagnostic,
        );
      usable(observation, item, deadline);
      diagnostic(item, observation, 'decision', 'ACCEPTED');
      accepted = true;
      return decision;
    } finally {
      if (deps.timing)
        metric('decision', observation, {
          edge: 'end',
          line: item.line,
          outcome: accepted ? 'ok' : 'failed',
          ms: deps.now() - started,
        });
    }
  };
  let dispatchStarted: number | undefined;
  const observeRowSettle = (result: ActResult): void => {
    if (deps.rowSettle && (result.settle || result.send))
      observeTiming(deps.rowSettle, {
        ...result.settle,
        ...(result.send ? { send: result.send } : {}),
        stage: 'settle',
        edge: 'end',
        outcome: 'ok',
        at: deps.now(),
      });
  };
  const seenFor = (item: Item): WalkSequence['seenAfterTap'] => {
    const seen = sequence.seenAfterTap;
    if (!seen || item.kind !== 'wait') return undefined;
    // The replayed block after this one is built anew, so its Wait is another object with the same line and target.
    return seen.item === item ||
      (seen.item.line === item.line &&
        seen.item.target.quoted === item.target.quoted &&
        seen.item.target.exact === item.target.exact)
      ? seen
      : undefined;
  };
  // The early reading a Wait may count on this read, which lists its words no more. Once a read tells that a view hid
  // them, no later read of the step brings that reading back, also when the view has turned see-through since.
  const sightingOn = (
    item: Item & { kind: 'wait' },
    screen: Screen,
  ): WalkSequence['seenAfterTap'] => {
    const seen = seenFor(item);
    const { quoted } = item.declared ?? item.target;
    if (!seen || quoted === undefined) return undefined;
    const read = { gone: wordsLeft(quoted, screen), whole: appFront(screen) };
    const tells = judgeSighting(seen, read, screen);
    if (tells === 'hidden') sequence.seenAfterTap = undefined;
    return tells === 'shown' ? seen : undefined;
  };
  const watchNext = (item: Item, before: Screen) => {
    const next =
      block.items[block.items.indexOf(item) + 1] ??
      (opts.login ? undefined : opts.nextBlockItem?.());
    if (next?.kind !== 'wait') return undefined;
    // A replayed Wait may look for its stored testID alone; the message after the Tap counts by the plan's words.
    const target = next.declared ?? next.target;
    const { quoted } = target;
    if (quoted === undefined) return undefined;
    const asPlanned = { ...next, target };
    const old = [before];
    // Android marks an alert's window; an iOS reading has to say that no alert was open.
    const alertOpen = (s: Screen): boolean =>
      appAlertInFront(s) || appAlertProven(s) || (deps.platform !== 'android' && !s.noAlertOpen);
    let sentAt: number | undefined;
    return {
      sent: (): void => {
        sentAt ??= deps.now();
      },
      offer: (screen: Screen): void => {
        // Android may read once more before the send: that is the old screen too.
        if (sentAt === undefined) {
          old.push(screen);
          return;
        }
        // A view that these reads lose, and find again, may be another one.
        sightingOn(next, screen);
        // Words the old screen already held inside a longer text are not a message the Tap brought.
        if (
          ![...old, screen].some(alertOpen) &&
          old.every((o) => literalEvidence(o, quoted, 'contains').verdict !== 'pass')
        )
          seePartial(next, screen);
        // Words in an alert are not the page's message, and one open before the Tap may have covered the words.
        if (
          (!sequence.seenAfterTap || sequence.seenAfterTap.over.length) &&
          ![...old, screen].some(alertOpen) &&
          old.every((o) => wordsAppeared(asPlanned, o, screen))
        ) {
          const over = deps.platform === 'android' ? waitPictureRule(target).doubts(screen) : [];
          // Only a reading with nothing over the words is better proof than the first one.
          if (sequence.seenAfterTap && over.length) return;
          const found = visibleSelector(target, screen);
          sequence.seenAfterTap = {
            item: next,
            // Only the plan's own words: this reading's private values were never collected. A replay keeps what it stored.
            selector: next.declared
              ? exactSelector(next.target)
              : found && (found.id === quoted ? found : { text: quoted }),
            afterMs: deps.now() - sentAt,
            on: screen,
            over,
          };
        }
      },
    };
  };
  let watching: ReturnType<typeof watchNext>;
  // Assigned only here and in mutate: a clearing assignment in the step loop would make TypeScript take it as unset there.
  const stopWatching = (): void => {
    watching = undefined;
  };
  const dispatchMutation = async (
    item: Item,
    observation: Observation,
    kind: (typeof DISPATCH_ACTIONS)[number],
    send: (context: QaDispatchContext) => Promise<ActResult>,
    deadline = Infinity,
    owner: 'step' | 'recovery' = 'step',
    // Called once the input may have reached the app, also when the send then failed.
    onSent?: () => void,
  ): Promise<ActResult> => {
    // Every device input passes here, so this is the mode's one enforcement point.
    if (!admitDispatch(policy, item, kind, owner, deps.platform))
      throw new ResolutionError({
        refuse: INTERACTION_POLICY_VIOLATION,
        reason: `navigation-only mode refused a ${kind} dispatch; nothing was sent`,
      });
    const plannedPress = item.kind === 'press' && kind === 'press' && owner === 'step';
    if (plannedPress && pressMayHaveActed)
      throw new QaDispatchError('ACTION_OUTCOME_UNCERTAIN', 'dispatch-unconfirmed');
    // A consumed saved first Tap spent its gesture at authorization: no later dispatch of the item, of any kind.
    const spent = consumedBy(item);
    if (spent?.pressAuthorized)
      throw new QaDispatchError('ACTION_OUTCOME_UNCERTAIN', 'dispatch-unconfirmed');
    const preparedAt = deps.timing ? deps.now() : 0;
    dispatchStarted = deps.timing ? preparedAt : undefined;
    metric('mutation', observation, { edge: 'start' });
    let completed = false;
    // Whether this dispatch's sends are already counted, so a later throw does not count them again.
    let sendsCounted = false;
    const countSends = (count: number): void => {
      if (owner === 'step' && opts.recover !== false)
        sequence.stepSends = (sequence.stepSends ?? 0) + count;
    };
    if (plannedPress) {
      sequence.seenAfterTap = undefined;
      watching = watchNext(item, observation.screen);
    }
    const context = new (class extends QaDispatchContext {
      override get coverScreenshotAllowed(): boolean {
        return !picturesWithheld();
      }
      override get settleReadsWatched(): boolean {
        return plannedPress && watching !== undefined;
      }
      override async onSettleRead(read: unknown): Promise<void> {
        if (!plannedPress || !watching) return;
        const seen = await deps.settleScreen?.(read as ToolResult);
        if (seen) watching.offer(seen);
      }
      override authorize(): void {
        if (spent?.pressAuthorized) this.refuse('ACTION_OUTCOME_UNCERTAIN', 'dispatch-unconfirmed');
        super.authorize();
        deps.processGuard?.sent();
        if (spent && plannedPress) spent.pressAuthorized = true;
        history?.mark('dispatch', {
          stage: 'accepted',
          action: kind,
          owner,
          authorizations: this.authorizations,
          observation: observation.id,
        });
        sequence.authorizations = (sequence.authorizations ?? 0) + 1;
        mutationStarted = true;
        if (owner === 'step') stepDispatched = itemDispatched = true;
        diagnostic(
          item,
          observation,
          'dispatch',
          'ACCEPTED',
          this.authorizations,
          undefined,
          undefined,
          undefined,
          { action: kind },
        );
        if (deps.timing)
          metric('authorization', observation, {
            count: this.authorizations,
            ms: deps.now() - preparedAt,
          });
        super.check();
        dispatchedOn = observation.id;
        if (plannedPress) watching?.sent();
      }
    })(
      observationDeadline(observation.timing, deadline),
      deps.now,
      deps.cancelled,
      item.line,
      frontOp && {
        operation: frontOp,
        generation: frontOp.readGeneration,
        planned: !opts.login && owner === 'step',
      },
    );
    history?.deadline('caller', deadline, { action: kind, owner, observation: observation.id });
    if (owner === 'step') frontBase ??= observation.screen;
    try {
      context.check();
      if (item.kind === 'fill') privacy.didFill(fillText(item));
      // A scroll step's momentum outlives the step and its block; the next targeted dispatch settles first.
      if (item.kind === 'scroll') sequence.momentum = true;
      const result = await scoped(() => send(context));
      // The runner's attestation comes first: the act adapter reports a refusal thrown at the runner's
      // input edge as a possible mutation, though the context recorded that no input was sent.
      const unsent =
        context.refusedBeforeMutation ||
        (!result.ok && (result.executed === false || result.mutation === 'none'));
      if (!unsent) {
        countSends(context.authorizations);
        onSent?.();
      }
      sendsCounted = true;
      // A front stop reported while this action was still bound goes to the item's recovery.
      if (frontOp?.frontStopped) context.invalidate(context.authorizations === 0);
      observeRowSettle(result);
      if (kind === 'press' && result.liveCheck) {
        const counts = (guardRow(item.line).inconclusivePresses ??= {});
        counts[result.liveCheck] = (counts[result.liveCheck] ?? 0) + 1;
      }
      if (plannedPress && result.taps) guardRow(item.line).taps = result.taps;
      if (result.entryMismatch) fillMismatch = result.entryMismatch;
      context.assertComplete();
      if (plannedPress && pressDisposition(result) !== 'none') pressMayHaveActed = true;
      const resultCode = result.error?.split(':', 1)[0];
      diagnostic(
        item,
        observation,
        'dispatch',
        'COMPLETED',
        context.authorizations,
        undefined,
        undefined,
        undefined,
        {
          action: kind,
          ok: result.ok,
          ...(['none', 'observed', 'possible'].includes(result.mutation ?? '')
            ? { nativeMutation: result.mutation }
            : {}),
          ...(!result.ok
            ? { resultCode: DISPATCH_RESULT_CODES.find((code) => code === resultCode) ?? 'OTHER' }
            : {}),
        },
      );
      history?.mark('dispatch', {
        stage: 'completed',
        action: kind,
        owner,
        authorizations: context.authorizations,
        ok: result.ok,
        unsent,
        observation: observation.id,
      });
      if (plannedPress && result.ok && !unsent && context.authorizations === 1)
        history?.reads.completed('after-press');
      completed = true;
      return result;
    } catch (error) {
      if (!sendsCounted && !context.refusedBeforeMutation) {
        countSends(context.authorizations);
        if (context.authorizations > 0) onSent?.();
      }
      if (plannedPress && context.authorizations > 0 && !context.refusedBeforeMutation)
        pressMayHaveActed = true;
      if (isAbort(error)) throw error;
      if (context.refusal || error instanceof QaDispatchError) {
        const refusal = context.refusal ?? (error as QaDispatchError);
        if (refusal.code === 'EVIDENCE_EXPIRED')
          metric('expiry', observation, { outcome: 'failed' });
        const itemExpired = deps.now() >= deadline;
        diagnostic(
          item,
          observation,
          'dispatch',
          context.authorizations
            ? 'ACTION_INTERRUPTED'
            : refusal.code === 'EVIDENCE_EXPIRED' && itemExpired
              ? 'ITEM_DEADLINE_EXCEEDED'
              : refusal.code,
          context.authorizations,
          undefined,
          context.refusalDiagnostic,
          undefined,
          { action: kind },
        );
        if (refusal.code === 'EVIDENCE_EXPIRED' && context.authorizations === 0)
          throw new EvidenceExpired(itemExpired);
        const code =
          !context.authorizations || refusal.code === 'RUN_CANCELLED'
            ? refusal.code
            : context.refusedBeforeMutation
              ? 'TARGET_MOVED_BEFORE_DISPATCH'
              : 'ACTION_OUTCOME_UNCERTAIN';
        if (
          kind === 'press' &&
          context.authorizations > 0 &&
          context.refusalDiagnostic?.sendUnresolved
        ) {
          const row = guardRow(item.line);
          row.pressOutcomeUnknown = (row.pressOutcomeUnknown ?? 0) + 1;
        }
        const stepFill =
          deps.platform === 'ios' && item.kind === 'fill' && kind === 'fill' && owner === 'step';
        const lostBeforeSend = context.bindingLostBeforeSend;
        if (stepFill && lostBeforeSend && context.authorizations === 0)
          return {
            ok: false,
            proven: false,
            executed: false,
            mutation: 'none',
            bindingLost: lostBeforeSend,
            error:
              lostBeforeSend === 'bind-lost'
                ? 'TARGET_MOVED_BEFORE_DISPATCH: the bind snapshot no longer held the input the step bound'
                : 'TARGET_MOVED_BEFORE_DISPATCH: the bound input could not be rebound in the current snapshot',
          };
        // An iOS runner that refused the bound field at its input edge with nothing typed lost the
        // binding; the step's interim gate ends it as moved.
        if (code === 'TARGET_MOVED_BEFORE_DISPATCH' && stepFill)
          return {
            ok: false,
            proven: false,
            executed: false,
            mutation: 'none',
            bindingLost: 'dispatch-context',
            error: `TARGET_MOVED_BEFORE_DISPATCH: the runner refused the bound field at its input edge${
              context.refusalDiagnostic?.nativeCode
                ? ` (${context.refusalDiagnostic.nativeCode})`
                : ''
            }`,
          };
        throw new QaDispatchError(
          code,
          code === 'ACTION_OUTCOME_UNCERTAIN'
            ? uncertainReasonOf(refusal)
            : (context.movedCheck ?? refusal.movedCheck),
        );
      }
      throw error;
    } finally {
      context.releaseSends();
      if (deps.timing)
        metric('mutation', observation, {
          edge: 'end',
          outcome: completed ? 'ok' : 'failed',
          count: context.authorizations,
          ms: deps.now() - preparedAt,
        });
    }
  };
  // Whether iOS asks to open a link: in the app under test, or in an app with another name. An app's own alert
  // reads as front 'app'.
  const linkQuestionOf = ({ front, elements }: Screen): 'own' | 'other-app' | undefined => {
    const question = deps.linkSession?.question;
    if (question === undefined || front !== 'dialog') return undefined;
    if (elements.some((element) => element.label === question)) return 'own';
    return elements.some((element) => isLinkQuestion(element.label ?? ''))
      ? 'other-app'
      : undefined;
  };
  const linkContext = (item: Item): LinkContext => ({
    line: item.line,
    now: deps.now,
    sleep: pause,
    ...(deps.cancelled ? { cancelled: deps.cancelled } : {}),
  });
  const cancelLinkQuestion = async (item: Item, read: Observation, session: LinkSession) => {
    await mutate(
      item,
      read,
      'dialog',
      async (dispatch) => {
        dispatch.authorize();
        await session.cancelPrompt(linkContext(item));
        return { ok: true, proven: false, mutation: 'possible' };
      },
      deps.walkDeadlineMs,
      'recovery',
    );
  };
  // The one place that turns a touch withheld for a late system prompt into an error the step recovers from.
  const mutate = async (...args: Parameters<typeof dispatchMutation>): Promise<ActResult> => {
    const state = {
      mutationStarted,
      dispatchedOn,
      stepDispatched,
      itemDispatched,
      dispatchStarted,
    };
    const result = await dispatchMutation(...args);
    const owner = args[5] ?? 'step';
    if (owner === 'step' && result.ok && linkQuestionOf(args[1].screen))
      sequence.linkUnasked = undefined;
    if (owner !== 'step' || result.ok) return result;
    const code = result.error?.split(':', 1)[0];
    if (code !== 'SYSTEM_ALERT_INTERRUPTION' && code !== 'SYSTEM_ALERT_UNREADABLE') return result;
    const doubleTap = args[0].kind === 'press' && args[0].double;
    // The prompt itself changes the screen, so a later read of that change must not pass this touch.
    // A Double tap never passes on a changed screen: its two-tap read-back refuses the line instead.
    if (result.mutation !== 'none' && doubleTap) return result;
    if (result.mutation !== 'none')
      throw new QaDispatchError('ACTION_OUTCOME_UNCERTAIN', 'dispatch-unconfirmed');
    ({ mutationStarted, dispatchedOn, stepDispatched, itemDispatched, dispatchStarted } = state);
    if (code === 'SYSTEM_ALERT_INTERRUPTION') throw new LatePromptError();
    throw new ResolutionError({
      refuse: 'SYSTEM_ALERT_UNREADABLE',
      reason:
        'a system prompt is open over the app and shows no button QaReN can press; the touch it stopped was not sent',
    });
  };
  // An Open link line. Whatever ends it before the send is thrown, so the step loop's own recovery, runner
  // check and refusals apply as to any step; from the send on it decides itself and never sends again.
  const linkLine = async (
    item: Item & { kind: 'link' },
    attempt: number,
  ): Promise<WalkOutcome | undefined> => {
    if (itemDispatched)
      throw new QaDispatchError('ACTION_OUTCOME_UNCERTAIN', 'dispatch-unconfirmed');
    const refused = (
      message: string,
      remedy?: 'link-not-sent' | 'link-other-app',
    ): WalkOutcome => ({
      ...failed(item, attempt, message, latest, undefined),
      refusal: refuseItem(item, { code: LINK_NOT_DELIVERED, message, remedy }),
    });
    const session = deps.linkSession;
    if (!session) return refused(LINK_UNAVAILABLE);
    const processLost = (): ResolutionError => {
      appProcessLost('app-process-changed');
      return processChanged();
    };
    if (session.appProcess && !processGuard?.read) {
      const expected = await readAppProcess(session.appProcess);
      if (expected === undefined) throw processLost();
      processGuard = { expected, read: session.appProcess };
    }
    const incomplete = (): ResolutionError =>
      new ResolutionError({
        refuse: 'SCREEN_EVIDENCE_INCOMPLETE',
        reason: 'NATIVE_ACQUISITION_UNUSABLE',
      });
    // What a read that could not be used means for the next one; anything else ends the line.
    const unusable = (error: unknown): NativeSnapshotIncomplete | ResolutionError | undefined => {
      if (error instanceof NativeSnapshotIncomplete) {
        sequence.captureUnknown = true;
        return error;
      }
      return error instanceof ResolutionError && error.code === 'SCREEN_EVIDENCE_INCOMPLETE'
        ? error
        : undefined;
    };

    const until = itemDeadline!;
    let before: Observation | undefined;
    let ready = false;
    let failure: NativeSnapshotIncomplete | ResolutionError | undefined;
    let reads = 0;
    const waitedFrom = deps.now();
    // The read count bounds the wait too, so a clock that does not advance cannot hold it open.
    while (!ready && reads <= WAIT_BUDGET_MS / WAIT_POLL_MS) {
      reads += 1;
      try {
        const read = await captureOnce(undefined, false, false, 'resolve', until);
        const refusal = linkScreenRefusal(read.screen);
        if (refusal === 'not-in-front')
          throw new ResolutionError(
            read.screen.front === 'dialog'
              ? {
                  refuse: 'SYSTEM_DIALOG_INTERRUPTED',
                  reason: 'a system dialog is in front of the app; the link was not sent',
                }
              : {
                  refuse: 'TARGET_NOT_FOUND',
                  reason: `${
                    SETTLE_ENDED_BY[read.screen.front as keyof typeof SETTLE_ENDED_BY]
                  } is in front of the app; the link was not sent`,
                },
          );
        before = read;
        failure = refusal === 'incomplete' ? incomplete() : undefined;
        ready = refusal === undefined;
      } catch (error) {
        if (error instanceof CaptureDeadline) break;
        failure = unusable(error);
        if (!failure) throw error;
      }
      const left = until - deps.now();
      if (ready || left <= 0) break;
      await pause(Math.min(WAIT_POLL_MS, left));
    }
    if (reads > 1) implicitWaitMs = deps.now() - itemStartedAt;
    if (failure)
      throw failure instanceof NativeSnapshotIncomplete
        ? failure.withReads(reads, deps.now() - waitedFrom)
        : failure;
    if (!before) {
      // No read finished: Android may name what covers the app; otherwise QaReN's own runner is asked first.
      const unread = new NativeCaptureError();
      if (await coveringFront()) throw unread;
      throw new RunnerQuestion(
        () => captureRefusal(item, attempt, unread),
        deps.now() - waitedFrom,
      );
    }
    deps.note?.(
      `open-link ${JSON.stringify({
        line: item.line,
        front: before.screen.front,
        texts: before.screen.visibleText.length + (before.screen.labelText?.length ?? 0),
        native: before.screen.captureCoverage?.native ?? before.screen.coverage?.native,
        waitedMs: deps.now() - itemStartedAt,
        send: ready || sequence.targetFound === true,
      })}`,
    );
    if (!ready && sequence.targetFound !== true)
      return refused(
        sequence.targetFound === 'before-restart' ? LINK_NOT_SENT_SINCE_RESTART : LINK_NOT_SENT,
        'link-not-sent',
      );

    const context = linkContext(item);
    let sent: LinkSend | undefined;
    await mutate(
      item,
      before,
      'open-link',
      async (dispatch) => {
        if (session.prove) await session.prove();
        dispatch.authorize();
        sent = await session.open(item.url, context);
        return { ok: sent !== 'failed', proven: false, mutation: 'possible' };
      },
      deps.walkDeadlineMs,
    );
    if (sent === 'failed') return refused(LINK_COMMAND_FAILED);
    if (sent === undefined || sent === 'prompt-open') return refused(LINK_PROMPT_OPEN);

    const readUntil = deps.now() + WAIT_BUDGET_MS;
    let lost: NativeSnapshotIncomplete | ResolutionError | NativeCaptureError | undefined;
    let front: Screen['front'] | undefined;
    for (let polls = 0; polls <= WAIT_BUDGET_MS / WAIT_POLL_MS; polls += 1) {
      try {
        const read = await captureOnce(undefined, false, false, 'resolve', readUntil);
        const { screen } = read;
        front = screen.front;
        // iOS reads an alert only while the app itself is in front, and Android's names the app's own request.
        // The next line meets that alert, as it does after a Tap; only the link's own prompt holds the link back.
        const asked = linkQuestionOf(screen);
        if (asked === 'other-app') return refused(LINK_PROMPT_OTHER_APP, 'link-other-app');
        if (asked === 'own') {
          await cancelLinkQuestion(item, read, session);
          return refused(LINK_PROMPT_OPEN);
        }
        lost =
          (screen.captureCoverage?.native ?? screen.coverage?.native) === 'complete'
            ? undefined
            : incomplete();
        if (!lost && (front === 'app' || front === 'dialog')) {
          emit({
            ...base(item, attempt),
            outcome: 'pass',
            link: {
              start: 'open',
              prompt: front === 'dialog' && sent === 'none' ? 'other' : sent,
            },
          });
          // The screen the link opens may still be loading when the next Tap looks for its target.
          sequence.tapWait = { line: item.line, link: true };
          sequence.linkUnasked =
            deps.platform === 'ios' && sent !== 'answered' ? item.line : undefined;
          if (sequence.launchWait === true) sequence.launchWait = 'link';
          return undefined;
        }
      } catch (error) {
        if (error instanceof CaptureDeadline) break;
        lost = error instanceof NativeCaptureError ? error : unusable(error);
        if (!lost) throw error;
        front = undefined;
      }
      const left = readUntil - deps.now();
      if (left <= 0) break;
      await pause(Math.min(WAIT_POLL_MS, left));
    }
    if (front !== undefined && front !== 'app' && !lost)
      return refused(linkFrontMessage(`${SETTLE_ENDED_BY[front]} was in front of the app`));
    if (lost && !(lost instanceof NativeCaptureError)) {
      if (lost instanceof NativeSnapshotIncomplete) return captureRefusal(item, attempt, lost);
      throw lost;
    }
    // The app can only be named as not in front while QaReN's own runner still answers.
    if (deps.platform === 'android') {
      const covering = await deps.failureFront?.(1_000);
      return covering
        ? refused(linkFrontMessage(covering.refusal.message))
        : captureRefusal(item, attempt, new NativeCaptureError());
    }
    const runner = await deps.recoverRunner?.();
    if (runner === 'app-changed') throw processLost();
    // iOS reads show no alert while the app is not in front, so only the send's own look can name it.
    return runner === 'alive'
      ? refused(
          linkFrontMessage(sent === 'other' ? 'a system alert was in front of the app' : undefined),
        )
      : captureRefusal(item, attempt, new NativeCaptureError());
  };
  // Authored Hide the keyboard: its own line outcome, never the generic recovery or retry ladder.
  const hideKeyboard = async (
    item: Item & { kind: 'keyboard-hide' },
  ): Promise<WalkOutcome | undefined> => {
    const deadline = Math.min(
      deps.now() + HIDE_LINE_BUDGET_MS,
      itemDeadline ?? Infinity,
      deps.walkDeadlineMs ?? Infinity,
    );
    history?.deadline('hide-line', deadline);
    const hideCapture = async (budgetMs: number): Promise<HideObservation> => {
      assertActive();
      const id = ++sequence.observation;
      latestObservation = id;
      lineRead = undefined;
      const until = deps.now() + budgetMs;
      const startedAt = deps.now();
      history?.deadline('read', until, { observation: id, subread: 1, startedAt });
      const read = () =>
        captureScreen({
          observation: id,
          hideGuardRead: true,
          budgetMs: Math.max(0, until - startedAt),
        });
      const screen = await (history ? history.reads.capture('after-blur', read) : read());
      captured.set(screen, { at: startedAt, id });
      if (
        screen.front === 'dev-redbox' ||
        screen.front === 'dev-menu' ||
        screen.front === 'dev-fab'
      )
        markContinuity(sequence, { signal: 'dev-overlay', line, detail: { front: screen.front } });
      privacy.observe(screen);
      recordMediaLatch(privacy, sequence, deps, line);
      const completedAt = deps.now();
      if ((await deps.processGuard?.check(stepEnd(until))) === 'changed') {
        appProcessLost('app-process-changed');
        throw processChanged();
      }
      assertActive();
      const timing = admitObservation(startedAt, completedAt);
      if (!timing) throw new CaptureDeadline();
      captured.set(screen, { at: timing.completedAt, id });
      newest = screen;
      const observation: Observation = { screen, timing, id, platformPresence: false };
      lineRead = observation;
      literalReportRead = screen;
      return observation;
    };
    const result = await runKeyboardHideLine({
      platform: deps.platform,
      adapter: deps.keyboardHide,
      now: deps.now,
      deadline,
      assertActive,
      cancelled: () => deps.cancelled?.() === true,
      capture: hideCapture,
      mutate: async (observation, send) => {
        await mutate(
          item,
          observation as Observation,
          'keyboard-hide',
          async (context) => {
            await send(context);
            return { ok: true, proven: false };
          },
          deadline,
        );
      },
      pause,
      foreignFront: async () =>
        (await deps.failureFront?.(Math.min(1_000, deadline - deps.now())))?.refusal,
      devOverlayMessage: sequence.devOverlayAccepted
        ? DEV_ERROR_RECURRENCE
        : DEV_ERROR_REFUSALS.NO_SAFE_DISMISS,
    });
    if (result.kind === 'pass') {
      const shot = await shoot(item);
      emit({
        ...base(item, 1),
        ...(shot ? { screenshot: shot } : {}),
        reason: result.already
          ? 'Keyboard already hidden'
          : result.screenChanged
            ? 'Keyboard hidden; app screen changed'
            : 'Keyboard hidden',
        outcome: 'pass',
      });
      return undefined;
    }
    const captureCode = (result.captureError as { code?: unknown } | undefined)?.code;
    const captureRefusal =
      captureCode === 'PRIVATE_INPUT_CAPTURE_UNKNOWN' ||
      captureCode === 'NATIVE_SNAPSHOT_INCOMPLETE' ||
      captureCode === 'NATIVE_CAPTURE_UNAVAILABLE'
        ? captureCode
        : undefined;
    if (result.captureError) sequence.captureUnknown = true;
    const ended = (
      seen: string,
      extra: Partial<WalkOutcome> & { subreason?: UncertainReason | 'app-process-changed' },
    ) => {
      const { subreason, ...rest } = extra;
      emit({ ...base(item, 1), outcome: 'fail', reason: seen });
      return {
        block: { key: block.slug, outcome: 'fail', source: 'discovered' },
        rows,
        ...(privateFills.length ? { privateFills } : {}),
        ...(recoveries ? { recoveries } : {}),
        failure: { step: item.line, seen, ...(subreason ? { subreason } : {}) },
        ...rest,
      } satisfies WalkOutcome;
    };
    if (result.kind === 'uncertain') {
      const processChanged = result.processChanged === true;
      if (processChanged) appProcessLost('app-process-changed');
      const seen = processChanged ? `${HIDE_UNCERTAIN}; APP_PROCESS_CHANGED` : HIDE_UNCERTAIN;
      const outcome = ended(seen, {
        subreason: processChanged ? 'app-process-changed' : result.reason,
      });
      return { ...outcome, failure: { ...outcome.failure, cause: 'keyboard_hide' } };
    }
    const covering =
      captureRefusal && captureRefusal !== 'PRIVATE_INPUT_CAPTURE_UNKNOWN'
        ? await coveringFront()
        : undefined;
    const refusal = covering ?? {
      code: captureRefusal ?? result.code,
      message: captureRefusal
        ? 'The screen could not be read completely for Hide the keyboard; nothing was sent.'
        : result.message,
    };
    const outcome = ended(refusal.message, { refusal: refuseItem(item, refusal) });
    return { ...outcome, failure: { ...outcome.failure, cause: 'keyboard_hide' } };
  };
  // Wait for the app to restart: judged by the app's processes first, then by its screen. It sends nothing, and no
  // recovery or login runs in it: they could start the app themselves and then pass it.
  const awaitRestart = async (
    item: Item & { kind: 'app-restart' },
  ): Promise<WalkOutcome | undefined> => {
    const ended = (
      seen: string,
      screenshot?: string,
      refusal?: { code: string; message: string },
    ): WalkOutcome => {
      emit({
        ...base(item, 1),
        ...(screenshot ? { screenshot } : {}),
        outcome: 'fail',
        reason: seen,
      });
      return {
        block: { key: block.slug, outcome: 'fail', source: 'discovered' },
        rows,
        ...(privateFills.length ? { privateFills } : {}),
        ...(recoveries ? { recoveries } : {}),
        failure: { step: item.line, seen, ...(screenshot ? { screenshot } : {}) },
        ...(refusal ? { refusal: refuseItem(item, refusal) } : {}),
      };
    };
    // What the plan's earlier steps left for the next one belonged to the old process.
    sequence.plannedPress = undefined;
    sequence.tapWait = undefined;
    if (sequence.targetFound) sequence.targetFound = 'before-restart';
    const guard = deps.processGuard;
    const answer = (await guard?.restart(deps.walkDeadlineMs)) ?? 'unproven';
    assertActive();
    if (answer === 'kept') return ended(RESTART_KEPT);
    if (answer === 'unproven') return ended(RESTART_UNPROVEN);
    if (answer === 'ended')
      return ended(
        `the app's process ended, and QaReN could not prove a new one within ${RESTART_LIMIT}. ${ANDROID_PROCESS_ADVICE}`,
      );
    const readyBy = Math.min(
      deps.now() + (deps.appRestart?.readyMs ?? 0),
      deps.walkDeadlineMs ?? Infinity,
    );
    const metroPort = deps.appRestart?.metroPort;
    let shown: Screen | undefined;
    let unread: unknown;
    for (;;) {
      const id = ++sequence.observation;
      latestObservation = id;
      const startedAt = deps.now();
      try {
        // Not the wrapper that records React gaps: the connection is expected to be lost here, and only what this
        // line ends on counts.
        const screen = await watched(() =>
          scoped(() =>
            deps.captureScreen({ observation: id, budgetMs: Math.max(0, readyBy - startedAt) }),
          ),
        );
        unread = undefined;
        shown = latest = newest = screen;
        captured.set(screen, { at: startedAt, id });
        privacy.observe(screen);
        recordMediaLatch(privacy, sequence, deps, line);
      } catch (error) {
        if (isAbort(error)) throw error;
        if (!(error instanceof CaptureDeadline)) unread = error;
      }
      assertActive();
      if ((await guard!.running()) === false) {
        return ended(
          `APP_PROCESS_CHANGED: the app's new process ended before the app was ready again. ${ANDROID_PROCESS_ADVICE}`,
        );
      }
      const connected = metroPort === undefined || shown?.captureCoverage?.react === 'complete';
      if (!unread && shown && showsContent(shown) && connected) {
        sequence.launchWait = true;
        const shot = await shoot(item);
        emit({
          ...base(item, 1),
          ...(shot ? { screenshot: shot } : {}),
          reason: 'The app restarted and shows its screen again',
          outcome: 'pass',
        });
        return undefined;
      }
      const left = readyBy - deps.now();
      if (left <= 0) break;
      await pause(Math.min(WAIT_POLL_MS, left));
    }
    if (unread) {
      const covering = await coveringFront();
      if (covering) return ended(`${RESTART_NO_CONTENT}; ${covering.message}`);
      if (
        unread instanceof NativeCaptureError ||
        unread instanceof NativeSnapshotIncomplete ||
        unread instanceof PrivateInputCaptureError
      ) {
        sequence.captureUnknown = true;
        return captureRefusal(item, 1, unread);
      }
      throw unread;
    }
    const shot = shown && (await shoot(item));
    if (shown?.front === 'picker') return ended(RESTART_LAUNCHER, shot);
    if (shown && shown.front !== 'app')
      return ended(
        `${RESTART_NO_CONTENT}; ${SETTLE_ENDED_BY[shown.front]} is in front of it`,
        shot,
      );
    if (shown?.renderError) return ended(new RenderError().message, shot);
    if (!shown || !showsContent(shown)) return ended(RESTART_NO_CONTENT, shot);
    const message = `${REACT_COVERAGE_LOST_MESSAGE} After its restart the app must load from this run's Metro at http://127.0.0.1:${metroPort}.`;
    return ended(message, shot, { code: 'REACT_COVERAGE_LOST', message });
  };
  // Whether the plan's next line expects this step to restart the app; that line alone then judges it.
  const leftToRestart = (item: Item): boolean =>
    deps.platform === 'android' &&
    (item.kind === 'press' || item.kind === 'dialog') &&
    !opts.login &&
    (block.items[block.items.indexOf(item) + 1] ?? opts.nextBlockItem?.())?.kind === 'app-restart';
  const passToRestart = (item: Item, attempt: number): void => {
    emit({
      ...base(item, attempt),
      ...(item.kind === 'press' ? stored(pressSelector) : {}),
      outcome: 'pass',
      unverifiedPress: true,
      reason: LEFT_TO_RESTART,
    });
  };
  // Authored Sign or Draw on: its own line outcome. Strokes go out once; no recovery, retry or
  // replay ladder sends them again.
  const drawLine = async (item: Item & { kind: 'draw' }): Promise<WalkOutcome | undefined> => {
    // A saved login block proves its own draws: the plan item after it is not its proving step.
    // A declaration checks nothing on screen, so the step after it is the proving step.
    const next =
      block.items.slice(block.items.indexOf(item) + 1).find((later) => later.kind !== 'echo') ??
      (opts.login ? undefined : opts.nextBlockItem?.());
    const reads = new Map<number, Observation>();
    let last: Observation | undefined;
    let before: Observation | undefined;
    const result = await runDrawLine({
      platform: deps.platform,
      style: item.style,
      target: item.target,
      nextProves:
        !!next &&
        (next.kind === 'press' ||
          next.kind === 'fill' ||
          // What a person did after the strokes says nothing about the strokes.
          (next.kind === 'wait' && next.person === undefined) ||
          next.kind === 'check'),
      pause,
      capture: async (): Promise<DrawObservation> => {
        const observation = await captureOnce(item);
        reads.set(observation.id, observation);
        last = observation;
        return { screen: observation.screen, id: observation.id };
      },
      ...(deps.coverReads ? { layout: () => layoutRead(deps.coverReads!) } : {}),
      send: async (read, segment) => {
        const observation = reads.get(read.id);
        if (!deps.draw || !observation) return { kind: 'not-sent', code: 'DRAW_UNSUPPORTED' };
        before ??= observation;
        try {
          const act = await mutate(item, observation, 'draw', (context) =>
            deps.draw!(segment, context),
          );
          if (act.ok) return { kind: 'sent' };
          return act.executed === false || act.mutation === 'none'
            ? { kind: 'not-sent', code: act.error?.split(':', 1)[0] || 'OTHER' }
            : { kind: 'uncertain', code: 'ACTION_OUTCOME_UNCERTAIN' };
        } catch (error) {
          if (isAbort(error)) throw error;
          if (error instanceof EvidenceExpired)
            return { kind: 'not-sent', code: 'EVIDENCE_EXPIRED' };
          if (error instanceof QaDispatchError)
            return error.code === 'ACTION_OUTCOME_UNCERTAIN'
              ? { kind: 'uncertain', code: error.code }
              : { kind: 'not-sent', code: error.code };
          throw error;
        }
      },
      pixels: async (box, screen) => {
        assertActive();
        const strict =
          deps.videoPolicy === 'non-strict'
            ? currentInputs()?.hasStrictInputs
            : currentInputs()?.hasInputs;
        if (privacy.screenshotLatch(deps.videoPolicy) || strict) return { kind: 'withheld' };
        if (sequence.captureUnknown || metadataOnly || !deps.comparisonScreenshot)
          return { kind: 'unavailable' };
        let bytes: Uint8Array | undefined;
        try {
          bytes = await deps.comparisonScreenshot();
        } catch (error) {
          if (isAbort(error)) throw error;
        }
        assertActive();
        if (!bytes) return { kind: 'unavailable' };
        // Android frames and screenshots are both in pixels; iOS frames are points, scaled by the
        // screenshot's size against the app root.
        const root = applicationFrame(screen);
        const scale: PixelScale | undefined =
          screen.pointScale !== undefined
            ? 1
            : root && root.width > 0 && root.height > 0
              ? { width: root.width, height: root.height }
              : undefined;
        const crop = scale ? cropPng(bytes, box, scale) : undefined;
        return crop ? { kind: 'crop', crop } : { kind: 'unavailable' };
      },
    });
    const screen = last?.screen ?? latest;
    if (result.kind === 'target') {
      // A replayed stored selector that names nothing re-walks this line from its authored words, as a
      // press does; binding comes before any stroke, so nothing was sent. Ambiguity stays terminal.
      const replayMiss = replay && !!item.target.exact && result.code === 'TARGET_NOT_FOUND';
      const outcome = failed(
        item,
        1,
        `${result.code}: ${result.reason}`,
        screen,
        await shoot(item),
        undefined,
        replayMiss,
        result.code,
      );
      return outcome;
    }
    if (result.kind === 'refuse') {
      const outcome = failed(
        item,
        1,
        `${result.code}: ${result.message}`,
        screen,
        await shoot(item),
      );
      return {
        ...outcome,
        refusal: refuseItem(item, result),
        ...(outcome.failure && result.subreason
          ? {
              failure: {
                ...outcome.failure,
                subreason: result.subreason,
              },
            }
          : {}),
      };
    }
    const quoted = item.target.quoted;
    const selector =
      exactSelector(item.target) ??
      (quoted === undefined
        ? undefined
        : result.surface.testID === quoted
          ? { id: quoted }
          : { text: quoted });
    const shot = await shoot(item);
    const strokes = `; ${result.sent} of ${result.planned} strokes sent`;
    if (result.kind === 'unverified') {
      sequence.unverifiedDraw = {
        line: item.line,
        ...(before ? { before: before.screen } : {}),
      };
      emit({
        ...base(item, 1),
        ...stored(selector),
        ...(shot ? { screenshot: shot } : {}),
        reason: DRAW_PASS.unverified + strokes,
        unverifiedDraw: true,
        outcome: 'pass',
      });
      return undefined;
    }
    emit({
      ...base(item, 1),
      ...stored(selector),
      ...(shot ? { screenshot: shot } : {}),
      reason: DRAW_PASS[result.proof] + strokes,
      outcome: 'pass',
    });
    return undefined;
  };
  // The item after an unverified draw: a pass with its own proof settles the draw; an unverified
  // pass becomes DRAW_NOT_PROVEN, and a failure names the draw it could not prove.
  const proveDraw = (row: WalkRow): WalkRow => {
    const pending = sequence.unverifiedDraw;
    // Once a row of the proving line failed to prove the draw, later rows of that line keep it
    // pending, so the line still ends in DRAW_NOT_PROVEN.
    if (!pending || pending.proving !== row.line || pending.notProven) return row;
    if (row.outcome === 'pass') {
      const reason = typeof row.reason === 'string' ? row.reason : undefined;
      if (!row.unverifiedPress && !reason?.startsWith('UNVERIFIED_')) {
        sequence.unverifiedDraw = undefined;
        return row;
      }
      const message = `this step passed without its own proof, so it cannot prove the unverified draw on line ${pending.line}`;
      pending.notProven = message;
      return { ...row, outcome: 'fail', reason: `DRAW_NOT_PROVEN: ${message}` };
    }
    const after = `; after the unverified draw on line ${pending.line}`;
    return {
      ...row,
      reason: row.reason ? [...segments(row.reason), after] : after.slice(2),
    };
  };
  const drawNotProven = (): WalkOutcome | undefined => {
    const pending = sequence.unverifiedDraw;
    if (!pending?.notProven || pending.proving === undefined) return undefined;
    sequence.unverifiedDraw = undefined;
    const cause = { code: 'DRAW_NOT_PROVEN', message: pending.notProven };
    return {
      block: { key: block.slug, outcome: 'fail', source: 'discovered' },
      rows,
      ...(privateFills.length ? { privateFills } : {}),
      ...(recoveries ? { recoveries } : {}),
      failure: { step: pending.proving, seen: `DRAW_NOT_PROVEN: ${pending.notProven}` },
      refusal: activeItem?.line === pending.proving ? refuseItem(activeItem, cause) : cause,
    };
  };
  let shots = shotIndex;
  // This pass's first missed Android Tap per operation: the read that decided it, once its note is built.
  const pressMisses = new Map<number, number | undefined>();
  const pressPass = (item: Item): PressPass =>
    replay ? 'stored' : opts.fromLine === item.line ? 'repair' : 'walk';
  const operationFor = (line: number): number => {
    let operationId = operations.get(line);
    if (operationId === undefined) {
      operationId = sequence.operation = (sequence.operation ?? 0) + 1;
      operations.set(line, operationId);
    }
    return operationId;
  };
  const scrollBands = new Map<number, LedgerRow['scrollBand']>();
  const groundProofs = new Map<number, GroundProof>();
  const bandFor = (item: Item, target: Target, screen: Screen) =>
    scrollUntilBand(target, screen, (receipt) => scrollBands.set(item.line, receipt));
  const overlayRows = new Map<number, { observation: number; checks: OverlayHitReceipt[] }>();
  const guardRows = new Map<
    number,
    Pick<LedgerRow, 'inconclusivePresses' | 'pressOutcomeUnknown' | 'taps'>
  >();
  const guardRow = (line: number) => {
    let row = guardRows.get(line);
    if (!row) guardRows.set(line, (row = {}));
    return row;
  };
  const targetRows = new Map<
    number,
    Pick<LedgerRow, 'collapsed' | 'candidateExclusions' | 'coveredBy'>
  >();
  // Why the latest observation of a line named no cover.
  const coverGaps = new Map<number, WalkerCoverGap>();
  // The target whose cover the ordinary capture could not prove; one presence recapture may prove it.
  const coverTargets = new Map<number, Element>();
  // A listed raised view can name the cover when a presence read cannot. An unlisted one never can.
  const raisedCovers = new Map<number, RaisedHold>();
  // Whether iOS cut short the last reading of every view that raisedOver asked for.
  let everyViewCut = false;
  // Not a Double tap: its first touch can take the bar away, and the second, which the runner does not check again,
  // would land on the page behind it.
  const tapsDockedBar = (item: Item, element: Element, screen: Screen): boolean =>
    item.kind === 'press' &&
    !item.double &&
    deps.platform === 'ios' &&
    tapOnDockedBar(element, screen);
  // React counts the frames on a docked bar from the bar's corner, so at a point of the screen its hit test finds only
  // the page behind the bar. That page takes no touch there: name no cover, and take no presence read to look for one.
  const coverOf = (item: Item, element: Element, screen: Screen): ReturnType<typeof coverOwner> =>
    tapsDockedBar(item, element, screen)
      ? { gap: 'multiple-windows' }
      : coverOwner(element, screen);
  const recordCover = (
    line: number,
    cover: ReturnType<typeof coverOwner> | { gap: WalkerCoverGap } | undefined,
  ): void => {
    // Each observation states its own cover, or why none is named.
    const { coveredBy: _previous, ...facts } = targetRows.get(line) ?? {};
    coverGaps.delete(line);
    if (cover && 'gap' in cover) coverGaps.set(line, cover.gap);
    targetRows.set(line, {
      ...facts,
      ...(cover && 'owner' in cover
        ? {
            coveredBy: {
              ref: cover.owner.ref,
              kind: cover.owner.kind,
              frame: cover.frame,
              ...(isDeclineLabel(cover.owner.label) ? { label: cover.owner.label } : {}),
            },
          }
        : {}),
    });
  };
  // A covered iOS refusal whose ordinary capture could not tie React hosts to native nodes takes the
  // one presence recapture; whatever it fails to prove stays unproven and never adds a refusal, so it
  // does not go through presenceRecapture, which throws on other failures.
  const proveCover = async (
    item: Exclude<Item, { kind: 'check' }>,
    until?: number,
  ): Promise<Observation | undefined> => {
    const proven = await presenceCover(item, until);
    const raised = namedHold(raisedCovers.get(item.line));
    const gap = coverGaps.get(item.line);
    if (raised && gap && gap !== 'none' && gap !== 'reaches-target') recordCover(item.line, raised);
    return proven;
  };
  const presenceCover = async (
    item: Exclude<Item, { kind: 'check' }>,
    until?: number,
  ): Promise<Observation | undefined> => {
    const target = coverTargets.get(item.line);
    coverTargets.delete(item.line);
    if (deps.platform !== 'ios' || !target || coverGaps.get(item.line) !== 'no-native-presence')
      return;
    let proven: Observation | undefined;
    try {
      proven = await captureOnce(item, false, false, 'provenance', until);
    } catch (error) {
      if (isAbort(error)) throw error;
      // The step goes on without the proof, but nothing shows that no private input was on screen.
      if (error instanceof NativeSnapshotIncomplete || error instanceof PrivateInputCaptureError)
        sequence.captureUnknown = true;
    }
    if (!proven) {
      coverGaps.set(item.line, 'presence-recapture-incomplete');
      return;
    }
    const matches = proven.screen.elements.filter((e) => sameIdentity(e, target));
    recordCover(
      item.line,
      matches.length === 1
        ? coverOf(item, matches[0], proven.screen)
        : { gap: 'target-not-recaptured' },
    );
    return proven;
  };
  // The proof a list's band is free of plain layers: the first witness whose native hit read is
  // hittable, or why none was.
  const readWitnesses = async (
    item: Item,
    observation: Observation,
    witnesses: Element[],
  ): Promise<GroundProof> => {
    if (!witnesses.length) return { status: 'no-witness' };
    let notHittable = 0;
    for (const witness of witnesses) {
      // A read that would outlive the observation never starts.
      if (observationDeadline(observation.timing) - deps.now() < WITNESS_READ_RESERVE_MS) break;
      const read = (await readHitWithReason(item, observation, witness)).result;
      if (read === 'hittable') return { status: 'proven', ref: witness.ref, kind: witness.kind };
      if (read === 'not-hittable') notHittable += 1;
    }
    return notHittable
      ? { status: 'witness-not-hittable', count: notHittable }
      : { status: 'witness-unavailable' };
  };
  // A list's band that release 2.2.1 finds taken may be taken only by plain layers: empty views holding
  // the whole band. It is free when one named element of the list, wholly inside the band without them,
  // reads natively hittable now. Only on a presence read with no keyboard shown; anything solid, and
  // every read that proves nothing, keeps the refusal. The outcome is recorded either way.
  const proveGround = async (
    item: Exclude<Item, { kind: 'check' }> & { kind: 'press' | 'fill' },
    observation: Observation,
    container: Element,
    target: Element | undefined,
    cover: CoveredBy | undefined,
  ): Promise<NativeNode['rect']> => {
    const screen = observation.screen;
    if (
      deps.platform !== 'ios' ||
      !observation.platformPresence ||
      screen.keyboardVisible !== false
    )
      return undefined;
    const settle = (proof: GroundProof): undefined => {
      groundProofs.set(item.line, proof);
      return undefined;
    };
    const solid = (view: Element | undefined): undefined => {
      const frame = view && elementFrame(view);
      if (view && frame)
        return settle({ status: 'solid-view', ref: view.ref, kind: view.kind, frame });
      return settle(
        cover
          ? { status: 'solid-view', ref: cover.ref, kind: cover.kind, frame: cover.frame }
          : { status: 'band-too-small' },
      );
    };
    const start = scrollUntilStartBand(item.target, screen);
    if (!start) return undefined;
    const plain = plainLayersOn(container, start, screen);
    if (!plain.length) return solid(foreignViewOnBand(container, start, screen));
    const leaveOut = new Set(plain);
    const band = scrollUntilBand(item.target, screen, undefined, leaveOut);
    if (!band || scrollBandTooSmall(band)) return settle({ status: 'band-too-small' });
    const onCover = cover && clip(band, cover.frame);
    if (onCover && onCover.width > 0 && onCover.height > 0) return solid(undefined);
    const foreign = foreignViewOnBand(container, band, screen, leaveOut);
    if (foreign) return solid(foreign);
    const proof = await readWitnesses(
      item,
      observation,
      groundWitnesses(container, band, screen, target),
    );
    groundProofs.set(item.line, proof);
    return proof.status === 'proven' ? band : undefined;
  };
  // A sideways list read as covered may be covered only by plain layers, as proveGround reads them for
  // a press: an iOS screen container can be captured beside its list, empty and over it. The list is
  // free of them when one named element of it, inside the band without them, reads natively hittable
  // now. Its own presence read proves those layers empty; every read that proves nothing keeps the
  // covered miss. The next observation is returned either way.
  const sidewaysGround = async (
    item: Extract<Item, { kind: 'scroll' }>,
    deadline: number,
    ownerOf: (screen: Screen) => Element | string,
  ): Promise<{ observation: Observation; owner?: Element; band?: ScrollBandReceipt }> => {
    const observation = await captureOnce(item, true, false, 'resolve', deadline);
    const screen = observation.screen;
    const settle = (proof: GroundProof) => {
      groundProofs.set(item.line, proof);
      return { observation };
    };
    const owner = ownerOf(screen);
    if (typeof owner === 'string' || screen.keyboardVisible !== false) return { observation };
    const start = horizontalStartBand(owner, screen);
    if (!start) return settle({ status: 'band-too-small' });
    const plain = plainLayersOn(owner, start, screen);
    if (!plain.length) return { observation };
    const leaveOut = new Set(plain);
    const band = horizontalScrollBand(owner, screen, leaveOut);
    const within = sidewaysDragBand(band);
    if (!within) return settle({ status: 'band-too-small' });
    const foreign = foreignViewOnBand(owner, within, screen, leaveOut);
    const frame = foreign && elementFrame(foreign);
    if (foreign && frame)
      return settle({ status: 'solid-view', ref: foreign.ref, kind: foreign.kind, frame });
    const proof = await readWitnesses(item, observation, groundWitnesses(owner, within, screen));
    groundProofs.set(item.line, proof);
    return proof.status === 'proven' ? { observation, owner, band } : { observation };
  };
  // After a proven cover check of a covered iOS refusal: the band of its one clearance drag, or why no
  // drag may be sent. Only a read proving nothing else takes the touch keeps today's band.
  const clearanceAfterProof = async (
    item: Exclude<Item, { kind: 'check' }> & { kind: 'press' | 'fill' },
    element: Element,
    observation: Observation,
  ): Promise<{ band: NativeNode['rect']; direction: 'up' | 'down' } | WithheldDrag> => {
    const screen = observation.screen;
    const cover = targetRows.get(item.line)?.coveredBy;
    const gap = coverGaps.get(item.line);
    if (!cover && (gap === 'none' || gap === 'reaches-target')) {
      groundProofs.set(item.line, { status: 'not-needed' });
      return { band: clearanceBand(element, screen), direction: clearanceScroll(element, screen) };
    }
    if (gap === 'presence-recapture-incomplete') return 'read-late';
    const container = ancestorsOf(element).find(isScrollContainer);
    if (!container || scrollUntilContainer(item.target, screen) !== container)
      return 'no-scroll-area';
    const today = bandFor(item, item.target, screen);
    const shared = today && cover && clip(today, cover.frame);
    const onCover = !!shared && shared.width > 0 && shared.height > 0;
    const free =
      !!today &&
      today.width > 0 &&
      today.height > 0 &&
      !onCover &&
      !foreignOnBand(container, today, screen);
    if (free) groundProofs.set(item.line, { status: 'not-needed' });
    const band = free ? today : await proveGround(item, observation, container, element, cover);
    if (!band) return 'no-free-part';
    const frame = elementFrame(element);
    return {
      band,
      direction: !frame || frame.y + frame.height / 2 >= band.y + band.height / 2 ? 'down' : 'up',
    };
  };
  // Match named offscreen scrolling without a free-ground check; the next read must still prove the press.
  const offscreenClearance = (
    element: Element,
    screen: Screen,
  ):
    | {
        band: NonNullable<NativeNode['rect']>;
        direction: 'up' | 'down';
        distance?: number;
        trimmedBy: { kind: string; frame: NonNullable<NativeNode['rect']> }[];
      }
    | undefined => {
    const frame = elementFrame(element);
    const clip = elementViewport(element);
    const trimmedBy: { kind: string; frame: NonNullable<NativeNode['rect']> }[] = [];
    const band = clearanceBand(element, screen, ({ kind, frame }) => {
      if (
        !trimmedBy.some(
          (cut) =>
            cut.frame.x === frame.x &&
            cut.frame.y === frame.y &&
            cut.frame.width === frame.width &&
            cut.frame.height === frame.height,
        )
      )
        trimmedBy.push({ kind, frame });
    });
    if (!frame || !clip || !band) return undefined;
    const centre = frame.y + frame.height / 2;
    if (centre >= clip.y && centre < clip.y + clip.height) return undefined;
    const distance = keyboardClearance(element, screen);
    return {
      band,
      direction: scrollTo(element).scroll,
      trimmedBy,
      ...(distance !== undefined ? { distance } : {}),
    };
  };
  const locatedClearance = (
    element: Element,
    screen: Screen,
    reactCover?: NonNullable<NativeNode['rect']>,
  ): {
    band: NonNullable<NativeNode['rect']> | null;
    direction?: 'up' | 'down';
    distance?: number;
    trimmedBy: { kind: string; frame: NonNullable<NativeNode['rect']> }[];
    withheld?: WithheldDrag;
  } => {
    const container = ancestorsOf(element).find(isScrollContainer);
    if (!container) return { band: null, trimmedBy: [], withheld: 'no-scroll-area' };
    const trimmedBy: { kind: string; frame: NonNullable<NativeNode['rect']> }[] = [];
    const recordTrim = (kind: string, rect: NonNullable<NativeNode['rect']>) => {
      if (
        !trimmedBy.some(
          ({ frame }) =>
            frame.x === rect.x &&
            frame.y === rect.y &&
            frame.width === rect.width &&
            frame.height === rect.height,
        )
      )
        trimmedBy.push({ kind, frame: rect });
    };
    const full = clearanceBand(element, screen, ({ kind, frame }) => recordTrim(kind, frame));
    const frame = elementFrame(element);
    if (!full || !frame || full.width <= 0 || full.height <= 0)
      return { band: full ?? null, trimmedBy, withheld: 'no-free-part' };
    // In one pass against the band's own edges, whatever the list order: a counted foreign view or the
    // cover across the top or bottom edge trims it, one across both withholds, and one across the
    // middle withholds through the unchanged checks below.
    const cover = coverOwner(element, screen);
    const covers = [
      ...('owner' in cover ? [{ kind: cover.owner.kind, rect: cover.frame }] : []),
      ...(reactCover ? [{ kind: 'react-cover', rect: reactCover }] : []),
    ];
    const edges = [
      ...foreignNodesOnBand(container, full, screen).map((node) => ({
        kind: node.kind,
        rect: elementFrame(node)!,
      })),
      ...covers.filter(({ rect }) => {
        const shared = clip(full, rect);
        return shared && shared.width > 0 && shared.height > 0;
      }),
    ];
    const [top, bottom] = [full.y, full.y + full.height];
    let [from, to] = [top, bottom];
    for (const { kind, rect } of edges) {
      const [start, end] = [rect.y, rect.y + rect.height];
      if (end <= top || start >= bottom) continue;
      if (start <= top && end >= bottom) {
        recordTrim(kind, rect);
        return { band: full, trimmedBy, withheld: 'no-free-part' };
      }
      if (start > top && end < bottom) continue;
      if (start <= top) from = Math.max(from, end);
      else to = Math.min(to, start);
      recordTrim(kind, rect);
    }
    const band = { ...full, y: from, height: to - from };
    // A band too low for a drag is refused here: the scroll handler must never refuse it after the fact.
    if (
      band.height < MIN_SCROLL_BAND_HEIGHT ||
      covers.some(({ rect }) => {
        const shared = clip(band, rect);
        return shared && shared.width > 0 && shared.height > 0;
      }) ||
      foreignOnBand(container, band, screen)
    )
      return { band, trimmedBy, withheld: 'no-free-part' };
    // Toward the middle of the trimmed band; a centre outside it travels exactly there.
    const centre = frame.y + frame.height / 2;
    const middle = band.y + band.height / 2;
    const outside = centre < band.y || centre >= band.y + band.height;
    return {
      band,
      direction: centre >= middle ? 'down' : 'up',
      ...(outside ? { distance: Math.abs(centre - middle) } : {}),
      trimmedBy,
    };
  };
  // A covered refusal that emits no other decision diagnostic still says why its cover was or was not
  // named; a line whose cover was never looked up emits nothing.
  const coverDecision = (
    item: Item,
    observation: Observation,
    facts: Omit<NonNullable<WalkerTimingDiagnostic['clearanceDiagnostic']>, 'coverGap'>,
  ): void => {
    if (!coverGaps.has(item.line) && !targetRows.get(item.line)?.coveredBy) return;
    diagnostic(item, observation, 'decision', 'CENTRE_COVERED', undefined, undefined, undefined, {
      ...facts,
      coverGap: coverGaps.get(item.line) ?? null,
    });
  };
  const coveredText = (kind: string, { x, y, width, height }: RaisedCover['frame']): string =>
    `; covered by ${kind} at ${[x, y, width, height].join(',')}`;
  // The proven cover for a refusal, as kind and frame, or the evidence gap that withheld it.
  const coverText = async (item: Exclude<Item, { kind: 'check' }>): Promise<string> => {
    await proveCover(item);
    const line = item.line;
    const cover = targetRows.get(line)?.coveredBy;
    if (cover) return coveredText(cover.kind, cover.frame);
    const gap = coverGaps.get(line);
    const hold = raisedCovers.get(line);
    const unread = unreadHold(hold);
    const risk = unread
      ? `; React places a view without a testID at ${frameText(unread.unread)}, and iOS listed only part of this page, so QaReN could not check whether that view takes the touch; give it a testID, or run this step with fewer views on the page`
      : hold === 'unlisted'
        ? '; React shows a pressable view that iOS does not list'
        : '';
    return gap ? `${risk}; no cover named (${gap})` : '';
  };
  const coveredReason = (cover: ListCover, sent: number): string => {
    const id = (testID: string) => buttonId(testID, privacy);
    let what: string;
    if (cover.kind === 'view') {
      const { x, y, width, height } = cover.frame;
      what =
        cover.testID === undefined
          ? `a view without a testID at ${[x, y, width, height].map(Math.round).join(',')}`
          : `the view ${id(cover.testID)}`;
    } else {
      what = `${COVER_WORDS[cover.kind]}${cover.holds === undefined ? '' : ` that holds ${id(cover.holds)}`}`;
    }
    return `SCROLL_CONTAINER_UNREACHABLE: ${what} covers the list and takes its touches, so no ${sent ? 'further ' : ''}drag was sent`;
  };
  const occlusionReason = ({ refusal, cover, owner }: TapOcclusion): Exclude<Reason, string> => {
    if (!cover)
      return [
        refusal,
        '; the runner named no control as the cover, and another window may have covered the point',
      ];
    const { x, y, width, height } = cover.frame;
    const at = `; covered by ${owner?.kind ?? 'a control'} at ${[x, y, width, height].join(',')}`;
    const testID = cover.identifier ?? owner?.testID;
    if (testID !== undefined) return [refusal, `${at}, testID ${buttonId(testID, privacy)}`];
    if (owner?.label === undefined) return [refusal, at];
    return [
      refusal,
      `${at}, labelled `,
      { app: owner.label, ...(concealsScreen(latest) ? { withheld: MASK } : {}) },
    ];
  };
  const withheldRows = new Map<number, NonNullable<LedgerRow['screenshotWithheld']>>();
  // Per line, what interruption recovery last decided; a dismissal stays on this line's later rows.
  const interruptions = new Map<number, InterruptionReceipt>();
  // Notes a read of the app that shows a Wait's words inside a longer text, by the rule a check line passes on.
  // A system prompt or an app alert shows its own words, not the app's. Saved logins and recovery steps number
  // their own lines, so only the plan's walk notes anything.
  const seePartial = (item: Item, screen: Screen): void => {
    if (opts.origin !== 'plan' || item.kind !== 'wait') return;
    if (screen.front !== 'app' || appAlertInFront(screen) || appAlertProven(screen)) return;
    const target = item.declared ?? item.target;
    const { quoted } = target;
    if (quoted === undefined || target.exact === 'id') return;
    // A read of the whole text is not one of a longer text, even where the keyboard or the screen edge hides it.
    // A field's line, `label: value`, is no element's label, and `literalEvidence` leaves the keyboard's lines out.
    const whole =
      literalEvidence(screen, quoted, 'equals').verdict === 'pass' ||
      (screen.paintedText ?? screen.visibleText).includes(quoted) ||
      screen.labelText?.includes(quoted) === true ||
      screen.elements.some((element) => element.label === quoted);
    // An element with others listed inside may only copy or join their words, a field's among them.
    const outer = new Set(screen.elements.flatMap(ancestorsOf));
    const own = literalCarriers(screen, quoted).some((e) => !isPossibleInput(e) && !outer.has(e));
    if (
      whole ||
      !own ||
      literalEvidence(screen, quoted, 'contains').verdict !== 'pass' ||
      screen.unresolvedText?.includes(quoted)
    )
      return;
    (sequence.partials ??= new Set()).add(item.line);
  };
  const emit = (row: WalkRow): void => {
    row = proveDraw(row);
    if (coverLook && row.line === coverLook.line && row.outcome !== 'retry') {
      for (const note of coverLook.notes()) deps.note?.(note);
      coverLook = undefined;
    }
    if (opts.origin) row = { ...row, origin: opts.origin };
    if (row.line === activeItem?.line && postActionDevError)
      row = {
        ...row,
        devError: postActionDevError,
        ...(row.outcome === 'pass' && postActionDevError.afterAction
          ? {
              reason:
                'development overlay warning: dismissed once; the next native test ID appeared',
            }
          : {}),
      };
    const scrollBand = scrollBands.get(row.line);
    if (scrollBand) row = { ...row, scrollBand };
    const groundProof = groundProofs.get(row.line);
    if (groundProof) row = { ...row, groundProof };
    const interruption = interruptions.get(row.line);
    // A veto on an earlier attempt says nothing about a pass; a dismissal explains it.
    if (interruption && (row.outcome !== 'pass' || interruption.outcome === 'dismissed'))
      row = { ...row, interruption };
    row = { ...row, ...targetRows.get(row.line) };
    const overlayChecks = overlayRows.get(row.line)?.checks;
    if (overlayChecks?.length) row = { ...row, overlayChecks };
    if (fillHandlerRefused)
      row = {
        ...row,
        reason: [
          ...(row.reason ? [...segments(row.reason), '; '] : []),
          'FILL_HANDLER_REFUSED: rung 3 was attempted and refused without mutation',
        ],
      };
    const withheld = withheldRows.get(row.line);
    withheldRows.delete(row.line);
    if (withheld) row = { ...row, screenshotWithheld: withheld };
    row = { ...row, ...guardRows.get(row.line) };
    guardRows.delete(row.line);
    const reactCoverage = reactGaps.get(row.line);
    row = {
      ...row,
      ...(fillMethod ? { method: fillMethod } : {}),
      ...(keyboardCleared ? { keyboardCleared } : {}),
      ...(firstTouchTaken ? { firstTouchTaken: true as const } : {}),
      ...(implicitWaitMs !== undefined ? { implicitWaitMs } : {}),
      ...(fillMismatch && row.outcome !== 'pass' ? { entryMismatch: fillMismatch } : {}),
      operationId: operationFor(row.line),
      ...(reactCoverage ? { reactCoverage } : {}),
      ...(reactCoverage || reactConnections.length ? { reactConnections } : {}),
    };
    reactConnections = [];
    let timing: RowTiming | undefined;
    try {
      timing = deps.rowTiming?.(row.t);
    } catch (error) {
      if (isAbort(error)) throw error;
      // Row timing is passive; the row is recorded without it.
    }
    const timed = timing ? { ...row, timing } : row;
    if ((row.outcome === 'pass' || row.outcome === 'declared') && !opts.login)
      sequence.planPassed = true;
    if (row.outcome === 'pass' && planWalk) {
      const kind = block.items.find((item) => item.line === row.line)?.kind;
      if (
        kind &&
        (ACTING_STEPS.has(kind) || (WAITING_STEPS.has(kind) && sequence.screenSince !== undefined))
      )
        sequence.screenSince = deps.now();
    }
    if (
      row.outcome === 'pass' &&
      !opts.login &&
      opts.recover !== false &&
      block.items.some((item) => item.line === row.line && findsTarget(item))
    )
      sequence.targetFound = true;
    if (row.outcome === 'pass' && !opts.login) {
      const press = sequence.plannedPress;
      if (
        opts.recover !== false &&
        press &&
        press.line !== row.line &&
        !block.items.some((item) => item.line === row.line && item.kind === 'field') &&
        (captured.get(latest)?.id ?? 0) > itemObservationStart
      ) {
        if (protectionLapses(latest)) sequence.plannedPress = undefined;
        else press.passedSince = true;
      }
      if (
        opts.recover !== false &&
        block.items.some((item) => item.line === row.line && item.kind === 'press')
      ) {
        // A decline that left its own read-back free of decline controls opened nothing to protect.
        const closed = declinePressClosed(pressDispatch, latest);
        sequence.plannedPress = closed
          ? undefined
          : {
              ...plannedSurface(latest, pressBase),
              line: row.line,
              ...(pressDispatch ? { record: pressDispatch } : {}),
            };
        // The screen this Tap opens may still be loading when the next Tap looks for its target.
        sequence.tapWait = { line: row.line };
        try {
          if (isDeclinePress(pressDispatch))
            deps.note?.(`decline-press=${JSON.stringify({ line: row.line, protected: !closed })}`);
        } catch {
          /* Diagnostics cannot change protection. */
        }
      }
    }
    rows.push(timed);
    deps.row(
      valueFree(timed),
      opts.origin === 'plan' && isMockWalk() ? lineSent(row.line) : undefined,
    );
  };
  // Ends the item with one failed row that carries only the refusal, not what the item last observed.
  const refuseLine = (item: Item, refusal: RefusalCause): WalkOutcome => {
    targetRows.delete(item.line);
    overlayRows.delete(item.line);
    groundProofs.delete(item.line);
    scrollBands.delete(item.line);
    emit({ ...base(item, currentAttempt), outcome: 'fail', reason: refusal.message });
    return {
      block: { key: block.slug, outcome: 'fail', source: 'discovered' },
      rows,
      ...(privateFills.length ? { privateFills } : {}),
      ...(recoveries ? { recoveries } : {}),
      failure: { step: item.line, seen: refusal.message },
      refusal: refuseItem(item, refusal),
    };
  };
  if (opts.origin === 'plan')
    sequence.refuseActive = (cause) => activeItem && refuseLine(activeItem, cause);
  const refuseRunnerDown = (item: Item): WalkOutcome => {
    const code = deps.platform === 'android' ? 'RN_ANDROID_RUNNER_DOWN' : 'RN_FAST_RUNNER_DOWN';
    emit({
      ...base(item, currentAttempt),
      block: 'runner-down',
      text: RUNNER_DOWN,
      outcome: 'fail',
      reason: code,
    });
    return {
      block: { key: 'runner-down', outcome: 'fail', source: 'discovered' },
      rows,
      ...(privateFills.length ? { privateFills } : {}),
      ...(recoveries ? { recoveries } : {}),
      failure: { step: item.line, seen: RUNNER_DOWN },
      refusal: refuseItem(item, { code, message: RUNNER_DOWN, remedy: 'walk-runner-down' }),
    };
  };
  const redact = (text: string): string => privacy.redact(text);
  // A stored selector is written to the action file, so it must not carry a protected value.
  const literals = new Set([...planLiterals([block]), ...storedIdentities(block)]);
  const stored = (selector: Selector | undefined): { selector?: Selector } => {
    const value = selector?.id ?? selector?.text;
    return selector &&
      value !== undefined &&
      !matchPrivate(value, privacy.privateSet('persisted'), 'persisted').hit &&
      (!privacy.screensWithheld || literals.has(value))
      ? { selector }
      : {};
  };
  // A Tap on a system prompt records words read from the screen. A run that keeps no screen text records them only
  // where the plan quotes the same words, whichever apostrophe it typed.
  const quotedPromptWords = new Set([...planLiterals([block])].map(foldApostrophes));
  const promptWordsKept = (value: string, policy: 'persisted' | 'identifier'): boolean =>
    !matchPrivate(value, privacy.privateSet('persisted'), policy).hit &&
    (!privacy.screensWithheld || quotedPromptWords.has(foldApostrophes(value)));
  const storedPrompt = (selector: Selector | undefined): { selector?: Selector } =>
    selector && promptWordsKept(selector.id ?? selector.text ?? '', 'persisted')
      ? { selector }
      : stored(selector);
  const exactSelector = (target: Target): Selector | undefined =>
    target.exact === 'id'
      ? { id: target.quoted }
      : target.exact === 'text'
        ? { text: target.quoted }
        : undefined;
  const targetSelector = (target: Target, observation: Observation) =>
    stored(visibleSelector(target, observation.screen, observation.overlayHits));
  const base = (item: Item, attempt: number): Omit<LedgerRow, 'outcome'> => ({
    block: block.slug,
    line: item.line,
    text: projectPlanLine(planLineText(item), privacy.privateSet()).text,
    attempt,
    kind: item.kind === 'check' ? 'check' : 'step',
    resolvedBy,
    t: deps.now(),
  });
  // iOS names a system dialog on its window node. Android sends that node without a name, so the dialog's first
  // text that is not a button speaks for it there.
  const systemDialogWords = (screen: Screen): Exclude<Reason, string> => {
    const title = screen.elements.find(
      (element) =>
        element.label?.trim() &&
        element.kind !== 'button' &&
        !element.offscreen &&
        !element.ref.startsWith('react:'),
    );
    if (!title) return [];
    const withheld = privacy.textWithheld(screen);
    return [
      ': ',
      {
        app: shown(privacy.redactElementLabel(title)),
        ...(withheld ? { withheld } : {}),
      },
    ];
  };
  // A dialog line refused before dispatch: the app alert in front is not one it may answer.
  const appAlertUnanswered = (
    item: Item,
    attempt: number,
    screen: Screen,
    answer: { refuse: AppAlertFacts; label?: string },
    screenshot: string | undefined,
  ): WalkOutcome => {
    const { refuse: facts } = answer;
    const why = facts.missing.includes('acknowledgement')
      ? 'its one button is not an acknowledgement word (OK, Close, Dismiss, Got it, Done, Continue)'
      : facts.missing.includes('single-action')
        ? facts.kind === 'action-sheet'
          ? 'it is an action sheet'
          : `it has ${facts.actions ?? 0} buttons, or its one button cannot be pressed`
        : 'QaReN could not tell which alert is in front';
    const outcome = failed(
      item,
      attempt,
      `APP_ALERT_UNANSWERED: the app's own alert is in front, and the dialog step does not answer it because ${why}; nothing was tapped`,
      screen,
      screenshot,
    );
    if (outcome.failure) {
      outcome.failure.subreason = 'app-alert-unanswered';
      outcome.failure.appAlert = facts;
      const label = answer.label;
      outcome.failure.suggestion =
        label !== undefined &&
        facts.missing.includes('acknowledgement') &&
        !currentInputs()?.hasInputs &&
        !privacy.screensWithheld
          ? `Tap the alert's button by its label: Tap "${redact(label)}".`
          : 'Tap the alert button you intend by its quoted label.';
    }
    return outcome;
  };
  // For a line that ends itself, outside the step loop's own catch: what Android has in front when the
  // screen could not be read and the line sent nothing.
  const coveringFront = async (): Promise<AndroidFailureFront['refusal'] | undefined> => {
    if (deps.platform !== 'android' || itemDispatched || deps.cancelled?.()) return undefined;
    const front = await deps.failureFront?.(1_000);
    assertActive();
    return front?.refusal;
  };
  const captureRefusal = (
    item: Item,
    attempt: number,
    error: NativeSnapshotIncomplete | PrivateInputCaptureError | NativeCaptureError,
    frontClause?: string,
  ): WalkOutcome => {
    const nativeFailure = error instanceof NativeCaptureError;
    const safe = nativeFailure
      ? new NativeCaptureError()
      : error instanceof NativeSnapshotIncomplete
        ? new NativeSnapshotIncomplete(error.nodes, error.causes).withReads(
            error.reads,
            error.elapsedMs,
          )
        : new PrivateInputCaptureError();
    const key = nativeFailure
      ? 'native-capture'
      : error instanceof NativeSnapshotIncomplete
        ? 'native-snapshot'
        : 'private-input-capture';
    const message = `${safe.message}${frontClause ?? ''}`;
    emit({
      block: key,
      line: item.line,
      text: message,
      attempt,
      kind: item.kind === 'check' ? 'check' : 'step',
      resolvedBy,
      t: deps.now(),
      outcome: 'fail',
      reason: safe.code,
    });
    return {
      block: { key, outcome: 'fail', source: 'discovered' },
      rows,
      ...(privateFills.length ? { privateFills } : {}),
      ...(recoveries ? { recoveries } : {}),
      failure: { step: item.line, seen: message },
      refusal: refuseItem(item, { code: safe.code, message }),
    };
  };
  const failed = (
    item: Item,
    attempt: number,
    reason: Reason,
    screen: Screen,
    screenshot: string | undefined,
    ref?: string,
    miss = false,
    // The refusal code when a step failed on its target; false when the walk ended for another cause.
    targetCode?: string | false,
    devError?: LedgerRow['devError'],
    // A Wait's definite stable absence: only then is the reported read checked for an element hidden in place.
    stableWaitMiss = false,
    duplicateWaitMiss = false,
    options?: {
      nameAppAlert?: true;
      keyboardMiss?: KeyboardMiss;
      drawnText?: 'cut';
      // A view hides the list: nothing tells whether the target is in it.
      listCovered?: boolean;
      openAlert?: true;
    },
  ): WalkOutcome => {
    const waitAlertMiss =
      options?.nameAppAlert &&
      !opts.login &&
      item.kind === 'wait' &&
      !item.precondition &&
      item.target.quoted !== undefined &&
      lineRead !== undefined &&
      // Android proves the alert by its window marker; iOS reads the alert node the runner sends.
      (deps.platform === 'android'
        ? appAlertProven(lineRead.screen)
        : deps.platform === 'ios' && appAlertInFront(lineRead.screen)) &&
      observationUsable(lineRead.timing, deps.now());
    const appAlertMiss = options?.openAlert || waitAlertMiss;
    const lineScreen = lineRead?.screen;
    const notes = [
      ...new Set(
        (overlayRows.get(item.line)?.checks ?? []).map(({ liveHit }) => hitProbeNote(liveHit)),
      ),
    ].join('');
    if (notes) reason = [...segments(reason), notes];
    const target = item.kind === 'check' ? undefined : stepTarget(item);
    if (target?.quoted !== undefined) emitQuotedTargetDiagnostic(screen, target.quoted, item.line);
    const row = base(item, attempt);
    const rejectedCheck = item.kind === 'check' && interruptions.has(item.line);
    const last = targetCode || rejectedCheck ? (newest ?? screen) : screen;
    const waitOrScroll = item.kind === 'wait' || item.kind === 'scroll';
    let lastScreen: Pick<LedgerFailure, 'screen' | 'suggestion' | 'subreason'> = {};
    // The summary failure.screen may carry and the read it was built from.
    let summarised: { screen: LedgerFailure['screen']; read: number } | undefined;
    if (item.kind !== 'check' && target && (waitOrScroll || targetCode)) {
      try {
        const diagnostic = targetMissDiagnostic(
          target,
          screen,
          item.line,
          item.kind === 'scroll',
          privacy,
          item.kind,
          deps.platform === 'android' &&
            stableWaitMiss &&
            target.quoted !== undefined &&
            target.exact !== 'id',
        );
        if (waitOrScroll) {
          if (
            !miss &&
            !options?.listCovered &&
            !(item.kind === 'wait' && item.precondition) &&
            diagnostic.reason !== 'evidence-incomplete'
          ) {
            const detail = `; target visibility: ${diagnostic.reason}`;
            reason = typeof reason === 'string' ? reason + detail : [...segments(reason), detail];
          }
          deps.targetMiss?.(diagnostic);
          if (diagnostic.labelsWithheld)
            reason = [...segments(reason), '; candidate labels are masked by the privacy rule'];
        }
        const pairingGap = placeholderPairingGap(target, last, item.kind);
        if (pairingGap) {
          const detail = `; placeholder pairing was unavailable because React coverage on this screen is ${pairingGap}; target the field by test id`;
          reason = typeof reason === 'string' ? reason + detail : [...segments(reason), detail];
        }
        // Only this line's newest read speaks for its target: an earlier line's read never does.
        const hidden =
          deps.platform === 'ios' &&
          (item.kind === 'press' || item.kind === 'wait') &&
          target.quoted !== undefined &&
          lineScreen &&
          (lineScreen === screen
            ? diagnostic.reason
            : targetMissDiagnostic(target, lineScreen, item.line, false, privacy, item.kind)
                .reason) === 'absent'
            ? hiddenFromAccessibility(target, lineScreen, 'exact')
            : undefined;
        if (hidden) {
          const detail = hiddenTextClause(hidden, target.quoted!, privacy);
          reason = typeof reason === 'string' ? reason + detail : [...segments(reason), detail];
        }
        const seen = captured.get(last);
        if (seen && targetCode) {
          const lastReason =
            last === screen
              ? diagnostic.reason
              : targetMissDiagnostic(
                  target,
                  last,
                  item.line,
                  item.kind === 'scroll',
                  privacy,
                  item.kind,
                ).reason;
          const now = screenNow(
            last,
            target,
            row.t - seen.at,
            dispatchedOn === seen.id,
            privacy,
            item.kind,
          );
          summarised = { screen: now, read: seen.id };
          const ambiguous =
            targetCode === 'TARGET_AMBIGUOUS' &&
            exactIdentities(last, target, item.kind).filter(
              ({ element }) => !element.offscreen && !element.ref.startsWith('react:'),
            ).length > 1;
          const duplicate =
            duplicateWaitMiss &&
            !miss &&
            item.kind === 'wait' &&
            !item.precondition &&
            targetCode === 'TARGET_NOT_FOUND' &&
            last.front === 'app' &&
            interruptions.get(item.line)?.provenance !== 'ownership' &&
            lastReason === 'present-but-unavailable'
              ? duplicateWaitSuggestion(target, last, seen.overlayHits)
              : undefined;
          const subreason = ambiguous ? 'ambiguous' : lastReason;
          // Android: the read failure.screen shows (last), with its own 'absent' diagnosis, carries the
          // hidden-in-place words and advice; they never describe another read.
          const hiddenInPlace =
            stableWaitMiss && subreason === 'absent'
              ? hiddenInPlaceElement(target, last)
              : undefined;
          if (hiddenInPlace) {
            const detail =
              '; on the read failure.screen shows, Android reports that element as not visible to the user, its frame overlapping the visible area with its centre inside it (hidden in place)';
            reason = typeof reason === 'string' ? reason + detail : [...segments(reason), detail];
          }
          const oversized =
            item.kind === 'wait' && subreason === 'absent'
              ? oversizedMiss(target, last)
              : undefined;
          lastScreen = {
            screen: now,
            suggestion: duplicate
              ? redact(duplicate)
              : // The hidden-in-place advice describes the same read as failure.screen.
                hiddenInPlace
                ? hiddenInPlaceSuggestion(hiddenInPlaceNeed(item, hiddenInPlace, last), item.line)
                : oversized
                  ? oversizedSuggestion(
                      item.line,
                      oversized.short === 'horizontal' ? 'wider' : 'taller',
                    )
                  : // A more specific diagnosis, such as a placeholder coverage gap, keeps its own advice.
                    targetCode === LAUNCH_MISS &&
                      subreason === 'absent' &&
                      target.quoted !== undefined &&
                      !isLinkTarget(target.quoted)
                    ? launchMissSuggestion(
                        privacy.redact(target.quoted),
                        item.line,
                        block.items
                          .slice(0, block.items.indexOf(item))
                          .reverse()
                          .find((earlier) => earlier.kind === 'wait')?.line,
                      )
                    : missSuggestion(
                        subreason,
                        target,
                        last,
                        now,
                        item.line,
                        item.kind,
                        deps.platform === 'ios',
                      ),
            subreason: duplicate ? 'duplicate-id' : subreason,
          };
        }
      } catch {
        // Diagnostics cannot change the failed step's outcome.
      }
    }
    // The hidden-text fallback's own press: a tap is named only when the runner executed it.
    const hiddenAct = item.kind === 'press' ? hiddenTap?.act : undefined;
    if (hiddenAct && hiddenTap) {
      const button = hiddenButton(hiddenTap);
      const detail =
        hiddenAct.executed !== false && hiddenAct.mutation !== 'none'
          ? targetCode === 'TARGET_NOT_FOUND'
            ? item.kind === 'press' && item.double
              ? `; its ${button} was double-tapped once through that text and the double tap showed no change`
              : `; its ${button} was tapped once through that text and the tap showed no change`
            : ''
          : hiddenAct === RAISED_OVER
            ? `; its ${button} was not tapped`
            : `; its ${button} was not tapped: the runner refused the press: ${hiddenAct.error ?? 'no reason given'}`;
      if (detail)
        reason = typeof reason === 'string' ? reason + detail : [...segments(reason), detail];
    }
    if (rejectedCheck) {
      try {
        const seen = captured.get(last);
        if (seen)
          lastScreen.screen = screenNow(
            last,
            recoveryTarget(item) ?? { phrase: '' },
            row.t - seen.at,
            dispatchedOn === seen.id,
            privacy,
            'wait',
          );
      } catch {}
    }
    if (pressVetoed === item && ((target && targetCode) || item.kind === 'check')) {
      // A check has no target diagnostics, so it keeps the note but no subreason.
      if (target)
        lastScreen = {
          ...(lastScreen.screen ? { screen: lastScreen.screen } : {}),
          subreason: 'previous-plan-press',
        };
      const press = sequence.plannedPress;
      reason = [
        ...segments(reason),
        press?.passedSince
          ? `; the planned press at line ${press.line} succeeded and later steps passed while a decline control stayed on screen; the next target was not found; automatic app dismissal was withheld`
          : PREVIOUS_PLAN_PRESS,
      ];
      const optIn = optInShaped(last);
      const decline =
        optIn ??
        (soleDecline(last)
          ? last.elements.find(
              (e) =>
                !e.offscreen &&
                !e.semantic?.nativePresence?.structural &&
                e.semantic?.press === 'supported',
            )
          : undefined);
      if (decline?.label && sequence.plannedPress?.line !== undefined) {
        const shape = optIn
          ? 'a permission opt-in with a decline and an accept control'
          : 'an app screen with only a decline control';
        reason = [
          ...segments(reason),
          `; ${shape} is in front; ${sequence.plannedPress.passedSince ? `the planned tap at line ${sequence.plannedPress.line}` : 'the previous planned tap'} may have opened it, so it was not dismissed`,
        ];
        const label = privacy.redactElementLabel(decline);
        lastScreen.suggestion =
          label === decline.label && !privacy.screensWithheld
            ? redact(`Add a step after line ${sequence.plannedPress.line}: Tap "${label}".`)
            : `Add a step after line ${sequence.plannedPress.line} that taps the decline control.`;
      }
    }
    const interruption = interruptions.get(item.line);
    // The keyboard is named only as the one cause: a withheld dismissal or a near miss beside it would name a wrong
    // second one.
    const keyboardMiss =
      appAlertMiss || lastScreen.subreason === 'duplicate-id' ? undefined : options?.keyboardMiss;
    if (
      interruption?.veto === 'later-target' &&
      interruption.targetLine !== undefined &&
      !keyboardMiss
    )
      reason = [
        ...segments(reason),
        `; an app screen is in front; automatic app dismissal was withheld because the later planned item at line ${interruption.targetLine} may target it`,
      ];
    // A later step that names the decline owns it: suggest the plan edit that frees this step.
    if (interruption?.provenance === 'ownership' && interruption.targetLine !== undefined)
      lastScreen = {
        ...lastScreen,
        suggestion: `line ${interruption.targetLine} targets this control; if the interruption is optional, move that step before line ${item.line} or remove it`,
      };
    if (interruptionWithheld?.item === item)
      reason = [...segments(reason), interruptionWithheld.clause];
    if (keyboardMiss) {
      const unhinted = segments(reason).map((part) =>
        typeof part === 'string'
          ? Object.values(NEAR_MISS).reduce<string>(
              (said, clause) => said.replace(clause, ''),
              part,
            )
          : part,
      );
      reason = [...unhinted, `; the on-screen keyboard covers this ${keyboardMiss.covers}`];
      lastScreen = {
        ...lastScreen,
        subreason: 'keyboard-covered',
        suggestion: `The keyboard covers this ${keyboardMiss.covers}. ${
          keyboardMiss.field
            ? 'Dismiss the keyboard with an in-app control first, or wait on text above the keyboard.'
            : 'Wait on the field or on text above the keyboard, or dismiss the keyboard with an in-app control first.'
        }`,
      };
    }
    if (appAlertMiss) reason = APP_ALERT_SEEN;
    // A saved login's walk shares the plan's partial lines and numbers its own lines. A replay miss is no failure yet.
    if (
      !miss &&
      opts.origin === 'plan' &&
      item.kind === 'wait' &&
      sequence.partials?.has(item.line)
    )
      reason = [...segments(reason), SIGHTING_SAID];
    const withheld = privacy.textWithheld(last);
    emit({
      ...row,
      ...(devError ? { devError } : {}),
      ...(ref ? { ref } : {}),
      ...(screenshot ? { screenshot } : {}),
      ...(options?.drawnText ? { drawnText: options.drawnText } : {}),
      outcome: miss ? 'retry' : 'fail',
      reason: miss && !appAlertMiss ? [...segments(reason), '; re-walking from this line'] : reason,
    });
    const outcome: WalkOutcome = {
      block: { key: block.slug, outcome: 'fail', source: 'discovered' },
      rows,
      ...(miss ? { miss: item.line } : {}),
      ...(privateFills.length ? { privateFills } : {}),
      ...(recoveries ? { recoveries } : {}),
      failure: {
        step: item.line,
        seen: appAlertMiss
          ? reason
          : [
              ...segments(reason),
              '; last observed on screen: ',
              {
                app: privacy.screenText(last).slice(0, 40).join(' | '),
                ...(withheld ? { withheld } : {}),
              },
            ],
        ...(screenshot ? { screenshot } : {}),
        ...lastScreen,
        ...(appAlertMiss
          ? {
              subreason: 'app-alert-in-front',
              suggestion: options?.openAlert ? APP_ALERT_SCROLL_NEXT : APP_ALERT_NEXT,
            }
          : {}),
      },
    };
    const operationId = operations.get(item.line);
    const decision = operationId === undefined ? undefined : pressMisses.get(operationId);
    if (
      operationId !== undefined &&
      decision !== undefined &&
      summarised &&
      outcome.failure?.screen === summarised.screen &&
      !currentInputs()?.hasInputs
    ) {
      pressMisses.set(operationId, undefined);
      try {
        const report: PressSelectorReport = {
          line: item.line,
          operationId,
          pass: pressPass(item),
          decision,
          summary: summarised.read,
        };
        deps.note?.(`${PRESS_SELECTOR_REPORT} ${JSON.stringify(report)}`);
      } catch (error) {
        // Passive: only cancellation leaves the failure's path.
        if (isAbort(error)) throw error;
      }
    }
    return outcome;
  };
  const finishPress = (
    item: Item,
    attempt: number,
    detail: string,
    subreason?: PressRetryReason,
  ): WalkOutcome => {
    targetRows.delete(item.line);
    overlayRows.delete(item.line);
    scrollBands.delete(item.line);
    groundProofs.delete(item.line);
    emit({ ...base(item, attempt), outcome: 'fail', reason: detail });
    return {
      block: { key: block.slug, outcome: 'fail', source: 'discovered' },
      rows,
      ...(privateFills.length ? { privateFills } : {}),
      ...(recoveries ? { recoveries } : {}),
      failure: { step: item.line, seen: detail, ...(subreason ? { subreason } : {}) },
    };
  };
  const withSubreason = (
    outcome: WalkOutcome,
    subreason?: LedgerFailure['subreason'],
  ): WalkOutcome =>
    outcome.failure && subreason
      ? { ...outcome, failure: { ...outcome.failure, subreason } }
      : outcome;
  // A nested failure's fixed advice the outer failure carries when it has none of its own.
  const withSuggestion = (outcome: WalkOutcome, suggestion?: string): WalkOutcome =>
    outcome.failure && suggestion && !outcome.failure.suggestion
      ? { ...outcome, failure: { ...outcome.failure, suggestion } }
      : outcome;
  const nestedSubreason = (nested: WalkOutcome): { subreason?: UncertainReason } => {
    const subreason = asUncertainReason(nested.failure?.subreason);
    return subreason ? { subreason } : {};
  };
  const withCause = (outcome: WalkOutcome, cause?: LedgerFailure['cause']): WalkOutcome =>
    outcome.failure && cause ? { ...outcome, failure: { ...outcome.failure, cause } } : outcome;
  // The judged screen and any post-recovery capture must both show the app.
  const judged = (outcome: WalkOutcome, screen: Screen): WalkOutcome =>
    outcome.failure && screen.front === 'app' && latest.front === 'app'
      ? { ...outcome, failure: { ...outcome.failure, kind: 'step' } }
      : outcome;
  const shoot = async (item: Item, foreignFront = false): Promise<string | undefined> => {
    assertActive();
    const latch = screenshotLatch(privacy, deps);
    if (latch) {
      recordMediaLatch(privacy, sequence, deps, line);
      metric('screenshot', undefined, {
        outcome: 'withheld',
        withheld: latch.reason,
        ...(latch.kind ? { kind: latch.kind } : {}),
        ...(latch.source ? { source: latch.source } : {}),
      });
      sequence.screenshots!.count += 1;
      withheldRows.set(item.line, latch.reason);
      return undefined;
    }
    if (foreignFront || sequence.captureUnknown || metadataOnly || latest.devError) {
      metric('screenshot', undefined, { outcome: 'withheld' });
      return undefined;
    }
    shots += 1;
    const started = deps.timing ? deps.now() : 0;
    metric('screenshot', undefined, { edge: 'start' });
    let shot: string | undefined;
    try {
      shot = await deps.screenshot(screenshotName(shots, item.line));
    } finally {
      if (deps.timing)
        metric('screenshot', undefined, {
          edge: 'end',
          outcome: shot ? 'ok' : 'failed',
          ms: deps.now() - started,
        });
    }
    assertActive();
    return shot;
  };
  const drawnRecapture = async (
    until: number,
  ): Promise<Observation | { drawnText: 'unread'; drawnCause: DrawnUnread }> => {
    try {
      return await captureOnce(undefined, false, false, 'drawn-text', until);
    } catch (error) {
      if (isAbort(error) || (error instanceof QaDispatchError && error.code === 'RUN_CANCELLED'))
        throw error;
      // The check keeps its pass, but nothing proves a private input was not on screen.
      if (error instanceof NativeSnapshotIncomplete || error instanceof PrivateInputCaptureError)
        sequence.captureUnknown = true;
      return drawnUnread(error instanceof CaptureDeadline ? 'budget' : 'screen-changed');
    }
  };
  // A read beside what is already decided: whatever goes wrong with it, the Wait's verdict, the tap or the scroll stands.
  // Only a drawing under an empty Toolbar refuses, when its layout fails twice.
  const coverRead = async <T>(
    stage: 'cover-layout' | 'cover-reading',
    read: () => Promise<T | undefined>,
  ): Promise<T | undefined> => {
    const started = deps.now();
    let value: T | undefined;
    try {
      value = await read();
    } catch (error) {
      if (isAbort(error) || (error instanceof QaDispatchError && error.code === 'RUN_CANCELLED'))
        throw error;
      // The Wait keeps its pass, but nothing proves a private input was not on screen.
      if (stage === 'cover-reading') sequence.captureUnknown = true;
    }
    metric(stage, undefined, {
      outcome: value === undefined ? 'failed' : 'ok',
      ms: deps.now() - started,
    });
    assertActive();
    return value;
  };
  const layoutRead = (reads: NonNullable<WalkerDeps['coverReads']>) =>
    coverRead('cover-layout', async () => {
      const left = (deps.walkDeadlineMs ?? Infinity) - deps.now();
      const budgetMs = Math.min(COVER_LAYOUT_MS, left);
      return budgetMs > 0 ? reads.layout(budgetMs) : undefined;
    });
  // The raised view that would take an iOS tap in place of its target, by a read of React alone and, where that cannot
  // tell and [mayLook] allows it, one reading of every view. `looked` means no hold stands after that reading: its
  // references replaced the ones in hand, so the tap needs a new read, and may not look again there. [found], the view
  // named just before over the same place, holds until a read shows it gone. Where iOS cuts that reading short, as it
  // would again on the same page, React's layout alone holds the tap, also in the new read before it. A reading that is
  // only late holds nothing.
  const raisedOver = async (
    item: Exclude<Item, { kind: 'check' }>,
    { screen }: Observation,
    element: Element,
    mayLook: boolean,
    found?: RaisedHold,
  ): Promise<RaisedHold | 'looked' | undefined> => {
    raisedCovers.delete(item.line);
    // That iOS cut a list short counts only for the tap it was read for, and for that tap's checks at the same place.
    if (mayLook && !found) everyViewCut = false;
    const reads = deps.coverReads;
    const evidence = screen.reactHostEvidence;
    const raises = evidence?.hosts.some(
      ({ pointerEvents }, host) => pointerEvents !== 'none' && isRaised(evidence, host),
    );
    if (deps.platform !== 'ios' || !reads || !(raises || found) || screen.front !== 'app')
      return undefined;
    const layout = await layoutRead(reads);
    // Only a Tap is judged on a bar docked on the keyboard: how a Fill reaches a field there is not proven yet.
    const coverIn = (
      target: Element,
      shown: Screen,
      read?: ReactHostEvidence,
      recheck?: 'unlisted' | 'unread',
    ) =>
      item.kind === 'fill' && dockedBarOf(target)
        ? undefined
        : raisedCover(target, shown, read, undefined, recheck);
    const again = found ? !namedHold(found) : !mayLook;
    const recheck = again ? (everyViewCut ? 'unread' : found && 'unlisted') : undefined;
    let over = layout && coverIn(element, screen, layout, recheck);
    let held = found ?? (over === 'look-held' ? 'unlisted' : undefined);
    const look = mayLook && (over === 'look' || over === 'look-held');
    if (look) {
      const until = Math.min(itemDeadline ?? Infinity, deps.walkDeadlineMs ?? Infinity);
      const seen: { cut?: boolean } = {};
      const every = await listEveryView(Number.isFinite(until) ? until : undefined, seen);
      const same = every?.screen.elements.filter((e) => sameIdentity(e, element)) ?? [];
      const told = every?.screen.front === 'app' && same.length === 1;
      over = told ? coverIn(same[0], every.screen) : undefined;
      everyViewCut = !!seen.cut;
      const unread = everyViewCut && !namedHold(held) && coverIn(element, screen, layout, 'unread');
      if (typeof unread === 'object') held = unread;
    }
    const cover = over === undefined || over === 'look' || over === 'look-held' ? held : over;
    if (cover && cover !== 'clear') {
      if (!namedHold(cover)) recordCover(item.line, { gap: 'unassociated-host' });
      raisedCovers.set(item.line, cover);
      return cover;
    }
    return look ? 'looked' : undefined;
  };
  // What covers the list a quoted Scroll until would drag on iOS, as listCover answers. [drag] is the drag it would send,
  // and [known] the last cover that it named over a list that iOS lists; [held] says that it waits for a cover. The known
  // one may stay open behind a web page, so a drag for such a page needs a read that proves where it starts.
  const listCovered = async (
    target: Target,
    screen: Screen,
    drag: UntilDrag | undefined,
    held: boolean,
    known: ListCover | undefined,
  ): Promise<ListCover | 'clear' | undefined> => {
    const reads = deps.coverReads;
    if (deps.platform !== 'ios' || !reads || target.quoted === undefined) return undefined;
    const listed = screen.elements.some(isScrollContainer);
    const inPage = drag && !drag.list && iosLists(target, screen);
    // A cover that iOS left the list out for is gone once iOS lists the list, also when nothing tells more.
    const untold = known && (held || inPage) ? known : listed ? 'clear' : undefined;
    const asked = drag && (drag.list || known) && listedDrag(drag, target, screen, reads);
    if (listed && !asked) return untold;
    const layout = await layoutRead(reads);
    const ask = (at?: ListedDrag) => layout && listCover(target, screen, layout, at);
    const over = ask(asked?.list && asked);
    if (over !== 'page') return over ?? untold;
    return known && drag && !(asked && ask({ ...asked, list: undefined })) ? known : 'clear';
  };
  // The screenshot of a passed Wait, and whether another view may hide the element it counted.
  const coverNote = async (
    item: Extract<Item, { kind: 'wait' }>,
    { screen, overlayHits }: Observation,
  ): Promise<{ shot?: string; cover?: CoverUnproven }> => {
    const reads = deps.coverReads;
    const listed = screen.everyView === 'read' && screen.reactHostEvidence?.typography;
    // Nothing of the app lies over a system dialog.
    const due =
      deps.platform === 'ios' &&
      screen.front === 'app' &&
      (listed || reads) &&
      waitCover(item.target, screen, undefined, overlayHits) !== undefined;
    if (!due) return { shot: await shoot(item) };
    const noted = (shot: string | undefined, answer: PaintCover | undefined) => {
      if (answer === 'clear') return { shot };
      return { shot, cover: answer === 'suspect' ? answer : ('unchecked' as const) };
    };
    if (listed || !reads)
      return noted(await shoot(item), waitCover(item.target, screen, undefined, overlayHits));
    const left = () => (deps.walkDeadlineMs ?? Infinity) - deps.now();
    const [shot, layout] = await Promise.all([shoot(item), layoutRead(reads)]);
    const first = layout && waitCover(item.target, screen, layout, overlayHits);
    if (first !== 'look') return noted(shot, first);
    const every = await coverRead('cover-reading', async () => {
      const budgetMs = left();
      if (budgetMs <= 0) return undefined;
      // No shorter limit: the runner answers one request at a time, so the step after a reading given up early would
      // find it busy and end as refused.
      const views = await watched(() =>
        reads.everyView(Number.isFinite(budgetMs) ? budgetMs : undefined),
      );
      // All this reading records is what must stay private: the video runs on past the Wait and may show what was read
      // here, and a later screen may show it as plain text.
      privacy.observeBetweenSteps(views);
      recordMediaLatch(privacy, sequence, deps, item.line);
      return views;
    });
    const same =
      every?.front === 'app' &&
      !every.renderError &&
      !every.devError &&
      every.appProcessIdentifier === screen.appProcessIdentifier &&
      (every.captureCoverage?.native ?? every.coverage?.native) === 'complete';
    return noted(shot, same ? waitCover(item.target, every) : undefined);
  };
  // A listed text is masked in output only: its check still reads what is drawn, or the list would change a verdict.
  const privateLiteral = (screen: Screen, literal: string): boolean =>
    privacy.redact(literal, false, 'readable') !== literal ||
    privacy.textWithheld(screen) !== undefined;
  const readableCarriers = (screen: Screen, literal: string): Element[] =>
    literalCarriers(screen, literal).filter(
      (carrier) =>
        carrier.kind !== 'input' &&
        !carrier.secure &&
        privacy.redactElementLabel(carrier, false, 'readable') === carrier.label,
    );
  type RectRead = CountedLine[] | 'not-read' | 'reader-timeout' | 'reader-failed' | 'budget';
  // Reads rectangles of one step screenshot, decoded once; equal rectangles are read once.
  const drawnShot = async (
    drawn: Extract<NonNullable<WalkerDeps['drawnText']>, { reader: unknown }>,
    shot: string,
    scale: PixelScale,
    until: number,
  ): Promise<((rect: NonNullable<NativeNode['rect']>) => Promise<RectRead>) | undefined> => {
    const bytes = await drawn.stepShot(shot);
    assertActive();
    const image = bytes && decodePng(bytes);
    if (!image) return undefined;
    const reads = new Map<string, RectRead>();
    return async (rect) => {
      const key = [rect.x, rect.y, rect.width, rect.height].join();
      const known = reads.get(key);
      if (known) return known;
      if (deps.now() >= until) return 'budget';
      const crop = cropImage(image, paddedRect(rect), scale);
      const lines = crop && (await drawn.reader.read(crop));
      assertActive();
      const read: RectRead =
        !crop || !lines
          ? 'not-read'
          : typeof lines === 'string'
            ? `reader-${lines}`
            : countedLines(lines, crop, rect);
      reads.set(key, read);
      return read;
    };
  };
  // Every carrier's text blocks in one confirming read: whole, or each one's cut, or why neither is proven.
  const judgeCarriers = async (
    screen: Screen,
    literal: string,
    read: (rect: NonNullable<NativeNode['rect']>) => Promise<RectRead>,
  ): Promise<{ drawnText: 'whole' } | { cuts: DrawnCut[] } | ReturnType<typeof drawnUnread>> => {
    const carriers = readableCarriers(screen, literal);
    if (!carriers.length) return drawnUnread('screen-changed');
    if (carriers.length > MAX_CARRIERS) return drawnUnread('too-many-carriers');
    const cuts: DrawnCut[] = [];
    let unread: DrawnUnread | undefined;
    // Outranks every other cause: the run counts the texts its reader could not check.
    let failedRead: DrawnUnread | undefined;
    for (const carrier of carriers) {
      const hosts = textHosts(screen, carrier, literal);
      if (!hosts.length) unread = 'no-text-facts';
      for (const host of hosts) {
        const rects = hostReads(screen, carrier, host);
        if ('unread' in rects) {
          unread ??= rects.unread;
          continue;
        }
        const hostLines = await read(rects.whole);
        const insideLines = await read(rects.inside);
        if (typeof hostLines === 'string' || typeof insideLines === 'string') {
          failedRead ??= typeof hostLines === 'string' ? hostLines : (insideLines as DrawnUnread);
          continue;
        }
        const judgment = judgeDrawn({ content: host.content, literal, hostLines, insideLines });
        if (judgment.outcome === 'whole') return { drawnText: 'whole' };
        if (judgment.outcome === 'cut') cuts.push(judgment);
        else unread ??= 'not-a-cut';
      }
    }
    const cause = failedRead ?? unread;
    return cause ? drawnUnread(cause) : { cuts };
  };
  const confirmCut = async (
    item: Extract<Item, { kind: 'check' }>,
    drawn: Extract<NonNullable<WalkerDeps['drawnText']>, { reader: unknown }>,
    until: number,
  ): Promise<DrawnResult> => {
    let first: string | undefined;
    for (let round = 1; ; round += 1) {
      const left = until - deps.now();
      if (left <= 0) return drawnUnread('budget');
      await pause(Math.min(WAIT_POLL_MS, left));
      const observation = await drawnRecapture(until);
      if ('drawnText' in observation) return observation;
      const { screen } = observation;
      if (literalEvidence(screen, item.text, 'contains').verdict !== 'pass')
        return drawnUnread('screen-changed');
      // `shoot` would mark this row withheld, though it already names the check's own screenshot.
      if (screenshotLatch(privacy, deps)) return drawnNotRun('screenshot-withheld');
      if (privateLiteral(screen, item.text)) return drawnNotRun('private-literal');
      const scale = pixelScale(screen);
      if (!scale) return drawnNotRun('no-scale');
      const shot = await shoot(item);
      if (!shot) return drawnNotRun('screenshot-withheld');
      const read = await drawnShot(drawn, shot, scale, until);
      if (!read) return drawnUnread('not-read');
      const judgment = await judgeCarriers(screen, item.text, read);
      if (!('cuts' in judgment)) return judgment;
      const same = JSON.stringify(judgment.cuts.map(({ shape, shown }) => [shape, shown]));
      if (first !== undefined && first !== same) return drawnUnread('screen-changed');
      first = same;
      if (round < CUT_ROUNDS) continue;
      const cut = judgment.cuts.reduce((most, next) => (next.drawn > most.drawn ? next : most));
      return { drawnText: 'cut', cut, screen, shot };
    }
  };
  // Runs after a literal check passed on the accessibility tree; only a cut confirmed twice changes that verdict.
  const drawnCheck = async (
    item: Extract<Item, { kind: 'check' }>,
    screen: Screen,
    shot: string | undefined,
  ): Promise<DrawnResult> => {
    const drawn = deps.drawnText;
    if (!drawn) return drawnNotRun('platform');
    if ('off' in drawn) return drawnNotRun(drawn.off);
    if (!shot) return drawnNotRun('screenshot-withheld');
    const literal = item.text;
    if (privateLiteral(screen, literal)) return drawnNotRun('private-literal');
    const scale = pixelScale(screen);
    if (!scale) return drawnNotRun('no-scale');
    if (!literalCarriers(screen, literal).length) return drawnNotRun('no-carrier');
    const carriers = readableCarriers(screen, literal);
    if (!carriers.length) return drawnNotRun('private-element');
    if (drawn.reader.state() === 'unavailable') return drawnNotRun('reader-unavailable');
    const walkDeadline = deps.walkDeadlineMs ?? Infinity;
    const ready = await drawn.reader.ready(
      Math.max(0, Math.min(READER_WAIT_MS, walkDeadline - deps.now())),
    );
    assertActive();
    if (!ready) return drawnNotRun('reader-not-ready');
    if (carriers.length > MAX_CARRIERS) return drawnUnread('too-many-carriers');
    const read = await drawnShot(drawn, shot, scale, walkDeadline);
    if (!read) return drawnUnread('not-read');
    let unread: DrawnUnread | undefined;
    let suspect = false;
    for (const carrier of carriers) {
      const frame = elementFrame(carrier);
      const lines = frame ? await read(frame) : 'not-read';
      if (typeof lines === 'string') {
        unread ??= lines;
        continue;
      }
      const first = firstRead(lines, literal);
      if (first === 'whole') return { drawnText: 'whole' };
      suspect ||= first === 'suspect';
    }
    if (!suspect) return drawnUnread(unread ?? 'not-read');
    return confirmCut(item, drawn, Math.min(deps.now() + CUT_CONFIRM_MS, walkDeadline));
  };
  // Emits a passed check's row, or the failure when its literal is drawn cut off.
  const settlePassedCheck = async (
    item: Extract<Item, { kind: 'check' }>,
    screen: Screen,
    shot: string | undefined,
  ): Promise<WalkOutcome | undefined> => {
    const drawn = item.literal ? await drawnCheck(item, screen, shot) : undefined;
    if (drawn?.drawnText === 'cut') {
      // The drawn beginning can hold half of a private text, which masking by value cannot find.
      const { reason, suggestion } = cutWords(
        item.text,
        drawn.cut,
        privacy.redact(item.text) === item.text,
      );
      const outcome = failed(
        item,
        1,
        reason,
        drawn.screen,
        drawn.shot,
        undefined,
        false,
        undefined,
        undefined,
        false,
        false,
        { drawnText: 'cut' },
      );
      return judged(
        outcome.failure
          ? {
              ...outcome,
              failure: {
                ...outcome.failure,
                subreason: 'text-cut',
                suggestion: redact(suggestion),
              },
            }
          : outcome,
        drawn.screen,
      );
    }
    const labelled = item.literal && literalEvidence(screen, item.text, 'contains').label;
    emit({
      ...base(item, 1),
      ...(shot ? { screenshot: shot } : {}),
      ...(labelled ? { reason: 'matched an accessibility label' } : {}),
      ...drawn,
      outcome: 'pass',
    });
    return undefined;
  };
  // Interim rule: an iOS Fill whose bound input was lost before typing ends here, sent once.
  const movedFillRefused = (
    item: Item,
    attempt: number,
    act: ActResult,
    screen: Screen,
    target: Element | undefined,
    ref: string | undefined,
  ): WalkOutcome => {
    const keyboard = keyboardState(screen);
    const origin: BindingLost | 'unclassified' = act.bindingLost ?? 'unclassified';
    try {
      deps.note?.(
        `fill-moved-refused ${JSON.stringify({ v: 1, line: item.line, origin, keyboard })}`,
      );
    } catch {
      /* Diagnostics cannot change the refusal. */
    }
    const outcome = failed(
      item,
      attempt,
      [
        // The step's code is the reason's prefix; a handler-classified loss keeps its own refusal inside.
        redact(
          act.error?.startsWith('TARGET_MOVED_BEFORE_DISPATCH')
            ? act.error
            : `TARGET_MOVED_BEFORE_DISPATCH: the fill lost its bound input before typing${act.error ? ` (${act.error})` : ''}`,
        ),
        ...(target
          ? [
              '; the target (',
              {
                app: identityText(target),
                ...(concealsScreen(screen) ? { withheld: MASK } : {}),
              },
              ')',
            ]
          : []),
        `; nothing was typed${movedKeyboard({ keyboard })}; QaReN does not send a moved Fill again on iOS; let the form settle before this Fill, for example wait for the field first`,
      ],
      screen,
      // No screenshot: privacy was judged on the screen before the send, and the field has since moved.
      undefined,
      ref,
      false,
      'TARGET_MOVED_BEFORE_DISPATCH',
    );
    return outcome.failure
      ? {
          ...outcome,
          failure: {
            ...outcome.failure,
            suggestion: `Let the form settle before the Fill at line ${item.line}, for example add a Wait step for the field before it.`,
          },
        }
      : outcome;
  };
  // One read-only iOS live hit read inside the observation's expiry; a late or failed read is 'unavailable'.
  const readHitWithReason = async (
    item: Item,
    observation: Observation,
    element: Element,
    deadline = Infinity,
  ): Promise<HitProbeRead> => {
    const generation = observation.screen.nativeGeneration;
    const rect = elementFrame(element);
    if (deps.platform !== 'ios' || !deps.hitProbe)
      return { result: 'unavailable', reason: 'no-reader' };
    if (generation === undefined) return { result: 'unavailable', reason: 'no-generation' };
    if (!rect) return { result: 'unavailable', reason: 'no-frame' };
    const context = new QaDispatchContext(
      observationDeadline(observation.timing, deadline),
      deps.now,
      () => cancellationSignal()?.aborted === true,
      item.line,
    );
    const timedOut = new Error('hit-probe-deadline');
    try {
      const read = await withDeadline(
        performance.now() + Math.max(0, context.deadline - deps.now()),
        timedOut,
        () =>
          deps.hitProbe!(element.ref, context, generation, {
            identifier: element.testID,
            label: element.label,
            rect,
          }),
      );
      if (!context.expired) return hitProbeRead(read);
      return { result: 'unavailable', reason: expiredHitProbeReason(context) };
    } catch (error) {
      if (isAbort(error) || (error instanceof QaDispatchError && error.code === 'RUN_CANCELLED'))
        throw error;
      return {
        result: 'unavailable',
        reason: error === timedOut ? 'late' : hitProbeErrorReason(error),
      };
    }
  };
  // Same-label duplicates left after proof: up to four the runner can identify get a live hit read.
  const probeDuplicates = async (
    item: Item & { kind: 'press' | 'fill' },
    observation: Observation,
    decided: Resolution,
  ): Promise<Resolution> => {
    if (!('refuse' in decided) || !decided.contenders) return decided;
    const screen = observation.screen;
    if (deps.platform !== 'ios' || !deps.hitProbe || screen.nativeGeneration === undefined)
      return decided;
    const contenders = decided.contenders.flatMap((ref) =>
      screen.elements.filter((element) => element.ref === ref),
    );
    if (contenders.some((element) => !probeIdentifiable(element, screen) || !elementFrame(element)))
      return {
        ...decided,
        reason: `${decided.reason}; cannot probe: the runner cannot identify each candidate uniquely`,
      };
    const exclusions: CandidateExclusion[] = [...(decided.candidateExclusions ?? [])];
    for (const element of contenders.slice(0, MAX_HIT_PROBES)) {
      // A read that would outlive the observation never runs.
      if (deps.now() >= observationDeadline(observation.timing)) break;
      if (nestedCandidate(element, contenders)) continue;
      if ((await readHitWithReason(item, observation, element)).result === 'not-hittable')
        exclusions.push(excludedCandidate(element, 'not-hittable'));
    }
    if (exclusions.length === (decided.candidateExclusions?.length ?? 0)) return decided;
    return contend(
      item,
      screen,
      contenders.filter((element) => !exclusions.some((x) => x.ref === element.ref)),
      exclusions,
      decided.collapsed,
    );
  };
  const probeOverlay = async (
    item: Item,
    observation: Observation,
    element: Element,
    deadline = Infinity,
  ): Promise<HitProbeResult> => {
    const facts = inferredOverlayCoverage(element, observation.screen);
    if (!facts) return 'unavailable';
    const hits = (observation.overlayHits ??= new OverlayHits(observation.screen));
    const cached = hits.get(element, observation.screen);
    if (cached) return cached;
    const { result, reason }: HitProbeRead = overlayProbeCoverage(element, observation.screen)
      ? await readHitWithReason(item, observation, element, deadline)
      : { result: 'unavailable', reason: 'not-identifiable' };
    hits.set(element, result);
    const stamp = captured.get(observation.screen);
    if (stamp?.id === observation.id) stamp.overlayHits = hits;
    let row = overlayRows.get(item.line);
    if (row?.observation !== observation.id) {
      row = { observation: observation.id, checks: [] };
      overlayRows.set(item.line, row);
    }
    row.checks.push({
      observation: observation.id,
      liveHit: result,
      predicate: facts,
      ...(reason ? { liveCheckReason: reason } : {}),
    });
    return result;
  };
  const visibilityProbe = (
    item: Item & { kind: 'wait' | 'scroll' },
    deadline = Infinity,
    checkObservation?: (screen: Screen) => void,
  ) => {
    let reasks = 0;
    return async (
      observation: Observation,
      initial?: ScreenDecision,
    ): Promise<{
      observation: Observation;
      found: boolean;
      unsure?: boolean;
      hidden?: true;
      wrapper?: Element;
    }> => {
      let decision = initial;
      let undecided: keyof typeof SCROLL_UNDECIDED = 'unsure';
      while (judgedAt(observation) < deadline) {
        checkObservation?.(observation.screen);
        if (overlayRows.get(item.line)?.observation !== observation.id)
          overlayRows.delete(item.line);
        try {
          if (deps.platform === 'ios') {
            const target = item.kind === 'wait' ? item.target : item.until!;
            for (const element of overlayProbeCandidates(target, observation.screen))
              await probeOverlay(item, observation, element, deadline);
          }
          decision = await decide(observation, undefined, item, deadline, decision);
          if (
            item.kind === 'scroll' &&
            decision.visibility &&
            'verdict' in decision.visibility &&
            decision.visibility.verdict === 'present'
          ) {
            const elements = observation.screen.elements.filter(
              (element) =>
                !scrollTargetCovered(element, observation.screen, observation.overlayHits),
            );
            if (elements.length !== observation.screen.elements.length)
              decision = await decide(
                { ...observation, screen: { ...observation.screen, elements, part: true } },
                undefined,
                item,
                deadline,
              );
          }
        } catch (error) {
          if (isAbort(error)) throw error;
          if (!(error instanceof EvidenceExpired)) throw error;
          if (error.itemExpired) throw error;
          metric('refresh', observation);
          await pause(Math.min(WAIT_POLL_MS, Math.max(0, deadline - deps.now())));
          if (deps.now() >= deadline) throw new EvidenceExpired(true);
          observation = await captureOnce(item, false, false, 'resolve', deadline);
          decision = undefined;
          continue;
        }
        const target = item.kind === 'wait' ? item.target : item.until!;
        if (target.quoted !== undefined) {
          const evidence = targetEvidence(target, observation.screen, observation.overlayHits);
          // A presence Wait counts a native text input hidden in place present on a visible id's terms
          // (Android: only its reads report hiddenInView). Asked right after targetEvidence, where a visible
          // id has already passed, so no later check can refuse what a visible id would not reach.
          if (
            evidence !== 'pass' &&
            presenceWait(item) &&
            hiddenInputPresence(target, observation.screen, observation.overlayHits)
          )
            return { observation, found: true, hidden: true };
          const wrapper =
            evidence !== 'pass' && deps.platform === 'ios' && presenceWait(item)
              ? wrapperPresence(target, observation.screen, observation.overlayHits)
              : undefined;
          if (wrapper) return { observation, found: true, wrapper };
          if (
            evidence !== 'pass' &&
            aggregateTargetVisible(target, observation.screen, observation.overlayHits)
          ) {
            try {
              deps.labelProvenanceDiagnostic?.({
                kind: 'label-provenance',
                line: item.line,
                ...unavailableProvenance(),
                requested: false,
                resolvedBy: 'aggregate-visibility',
              });
            } catch {}
            return { observation, found: true };
          }
          const listed =
            evidence !== 'pass' && item.kind === 'wait'
              ? await everyViewRead(target, observation, deadline)
              : undefined;
          if (listed) {
            observation = listed;
            decision = undefined;
            continue;
          }
          const scrollEvidence =
            item.kind === 'scroll'
              ? scrollUntilEvidence(target, observation.screen, observation.overlayHits)
              : evidence;
          return {
            observation,
            found: scrollEvidence === 'pass',
            unsure: scrollEvidence === 'unsure',
          };
        }
        const visibility = decision.visibility;
        if (!visibility)
          throw new ResolutionError({
            refuse: 'VISIBILITY_MISSING',
            reason: 'the screen decision contains no visibility judgment',
          });
        if ('refuse' in visibility) {
          if (visibility.diagnostic)
            diagnostic(
              item,
              observation,
              'decision',
              'SCREEN_EVIDENCE_INCOMPLETE',
              undefined,
              visibility.diagnostic,
            );
          throw new ResolutionError(visibility);
        }
        if (visibility.verdict === 'present') return { observation, found: true };
        if (visibility.verdict === 'absent') return { observation, found: false };
        if (visibility.verdict === 'pending' && item.kind === 'wait')
          return { observation, found: false };
        undecided =
          visibility.verdict === 'unsure'
            ? 'unsure'
            : HEADING_REQUEST.test(target.phrase)
              ? 'heading'
              : 'gaps';
        const remaining = deadline - deps.now();
        if (reasks >= CHECK.reasks || remaining <= 0) break;
        reasks += 1;
        metric('reask', observation);
        await pause(Math.min(WAIT_POLL_MS, remaining));
        if (deps.now() >= deadline) break;
        observation = await captureOnce(item, false, false, 'resolve', deadline);
        decision = undefined;
      }
      usable(observation, item, deadline);
      throw new ResolutionError({
        refuse: 'VISIBILITY_UNSURE',
        reason:
          item.kind === 'scroll'
            ? SCROLL_UNDECIDED[undecided]
            : 'visibility remained uncertain within the available re-ask budget',
      });
    };
  };
  const readFocus = async (testID: string): Promise<boolean> => {
    try {
      return (await deps.reactFocused!(testID)) === true;
    } catch (error) {
      if (isAbort(error)) throw error;
      return false;
    }
  };
  // Whether a Fill can type into a field only React lists: after a tap on its wrapper, or while it holds focus.
  const keyboardReaches = async (item: Item, screen: Screen): Promise<boolean> =>
    item.kind === 'fill' &&
    deps.typeFocused !== undefined &&
    (keyboardFallbackTarget(item, screen) !== undefined ||
      (screen.keyboardVisible === true &&
        deps.reactFocused !== undefined &&
        item.target.quoted !== undefined &&
        item.target.exact !== 'text' &&
        (await readFocus(item.target.quoted))));
  const focusProven = async (path: 'tap' | 'none', testID: string): Promise<boolean> => {
    const focused = await readFocus(testID);
    const at = deps.now();
    observeTiming(deps.timing, {
      stage: 'keyboard',
      edge: 'point',
      outcome: focused ? 'ok' : 'failed',
      at,
      ...(path === 'tap' && dispatchStarted !== undefined ? { ms: at - dispatchStarted } : {}),
      keyboard: true,
      proof: focused ? 'focused' : 'not-proven',
    });
    deps.note?.(
      `fallback-focus ${JSON.stringify({ v: 1, path, keyboard: true, proof: focused ? 'focused' : 'not-proven' })}`,
    );
    return focused;
  };
  const focusedReason = (quoted: string) =>
    `UNVERIFIED_FILL: typed with the keyboard into the field React reports focused ("${quoted}"); its final value was not validated`;
  // Counts travel as numbers beside the reason: masking a private value may mask any digit in the text.
  const keptNote = (entry: ActResult) =>
    entry.kept
      ? '; the field kept the same shorter value on every attempt'
      : entry.caseNormalized
        ? '; the field changed only the letter case'
        : '';
  const keptCounts = (entry: ActResult) =>
    entry.proven || currentInputs()?.hasStrictInputs
      ? {}
      : entry.kept
        ? { kept: { typed: entry.kept.typed, observed: [...entry.kept.observed] } }
        : entry.caseNormalized
          ? { caseNormalized: { chars: entry.caseNormalized.chars } }
          : {};
  // Fill ladder: one automatic step to rung 3 after a typing refusal that left the field in a known state.
  const stepUpFill = async (
    item: Item & { kind: 'fill' },
    failure: ActResult,
    testID: string | undefined,
    present: (screen: Screen) => boolean,
  ): Promise<ActResult | undefined> => {
    const deadline = itemStartedAt + FILL_LADDER_BUDGET_MS;
    if (
      fillHandlerAttempted ||
      !deps.setByHandler ||
      !testID ||
      failure.ok ||
      failure.ambiguous ||
      !failure.error?.startsWith('TEXT_ENTRY_UNVERIFIED') ||
      (failure.mutation !== 'none' && failure.mutation !== 'observed') ||
      deps.now() >= deadline
    )
      return undefined;
    const fresh = await settledCapture(item);
    usable(fresh, item);
    if (!present(fresh.screen)) return undefined;
    secretFill(
      item,
      fresh.screen.elements.find((element) => element.testID === testID),
    );
    try {
      const result = await mutate(
        item,
        fresh,
        'fill',
        (context) => {
          fillHandlerAttempted = true;
          return deps.setByHandler!(testID, fillText(item), context, secretFill(item), () =>
            promoteFill(item, testID),
          );
        },
        deadline,
        'step',
        () => privacy.didTypeInto(fillText(item), undefined, testID),
      );
      deps.note?.(
        `fill-ladder ${JSON.stringify({ v: 1, line: item.line, from: failure.method ?? 'keyboard', to: 'set-handler', ok: result.ok, mutation: result.mutation ?? null })}`,
      );
      if (!result.ok && result.mutation === 'none') {
        fillHandlerRefused = true;
        return undefined;
      }
      fillMethod = 'set-handler';
      return { ...result, method: 'set-handler' };
    } catch (error) {
      if (error instanceof EvidenceExpired) return undefined;
      throw error;
    }
  };
  const methodQualifier = (item: Item & { kind: 'fill' }): string | undefined =>
    fillMethod === 'set-handler' && !item.anyMethod
      ? "FILL_SET_BY_HANDLER: the value was set through the input's change handler, not typed; label the step (any method) to count it as proof"
      : undefined;
  const handlerReason = (item: Item & { kind: 'fill' }, entry: ActResult): string | undefined => {
    if (fillMethod !== 'set-handler') return undefined;
    const qualifier = methodQualifier(item);
    if (entry.proven) return qualifier;
    const unverified =
      'UNVERIFIED_FILL: set through the change handler; its final value could not be validated';
    return qualifier ? `${unverified}; ${qualifier}` : unverified;
  };
  // Without an observable native input, require React ancestry/value proof or focus and keyboard evidence.
  const keyboardFallback = async (
    item: Item & { kind: 'fill' },
    attempt: number,
    before: Observation,
    target: { element: Element; oracleTestID: string },
    scrolled = false,
    // Why a clearance drag was withheld: no drag is sent, and a refusal says this instead.
    withheld?: string,
    cover?: () => Promise<string>,
    looked = false,
  ): Promise<
    | WalkOutcome
    | {
        ref: string;
        element: Element;
        observation: Observation;
        identity: string;
        scrolled: boolean;
      }
    | 'typed'
  > => {
    const quoted = item.target.quoted!;
    const privateValue = secretFill(item, target.element);
    let tapped = false;
    const refuse = async (
      reason: string,
      screen: Screen,
      targetCode?: string,
      nothingTyped = true,
      screenshot?: string,
    ): Promise<WalkOutcome> => {
      if (withheld && !tapped)
        reason = `${reason ? `${reason}; ` : ''}${withheld}${(await cover?.()) ?? ''}`;
      return failed(
        item,
        attempt,
        nothingTyped ? `${reason}; nothing was typed` : reason,
        screen,
        screenshot,
        undefined,
        false,
        targetCode,
      );
    };
    const refuseUnderRaised = async (screen: Screen): Promise<WalkOutcome> => {
      const named = withheld && !tapped ? '' : await coverText(item);
      const after =
        scrolled && !withheld && !tapped ? `; "${quoted}" stayed off screen after one scroll` : '';
      return refuse(
        `${RAISED_OVER.error}${named}${after}`,
        screen,
        'TARGET_NOT_FOUND',
        true,
        await shoot(item),
      );
    };
    const tapField = async (
      observation: Observation,
      element: Element,
      liveHit: boolean,
      mayLook: boolean,
    ): Promise<ActResult | 'looked'> => {
      const over = await raisedOver(item, observation, element, mayLook);
      if (over === 'looked') return over;
      if (over) {
        const named = namedHold(over);
        if (named) recordCover(item.line, named);
        return RAISED_OVER;
      }
      return mutate(item, observation, 'press', (context) =>
        liveHit
          ? deps.press(element.ref, context, { requireLiveHit: true })
          : deps.press(element.ref, context),
      );
    };
    const proofMode = before.screen.keyboardVisible === true && deps.reactFocused !== undefined;
    if (before.screen.keyboardVisible !== false && !proofMode)
      return refuse(
        before.screen.keyboardVisible
          ? `the keyboard is already up before tapping "${quoted}"`
          : `the keyboard state before tapping "${quoted}" is unknown`,
        before.screen,
      );
    privacy.concealFallback(
      fillText(item),
      { secure: false, protectedValue: !shownTestPii(item, target.element, privateValue) },
      quoted,
      target.element.testID ?? target.element.label,
    );
    recordMediaLatch(privacy, sequence, deps, line);
    if (item.input === undefined && !privateFills.includes(item.line)) privateFills.push(item.line);
    let tap: ActResult | 'looked' | undefined;
    const overlay =
      deps.platform === 'ios' && inferredOverlayCoverage(target.element, before.screen);
    if (overlay && (await probeOverlay(item, before, target.element)) !== 'hittable')
      return refuse(
        `"${quoted}" ${INFERRED_FILL_UNAVAILABLE}${cutterText(overlay)}`,
        before.screen,
        'TARGET_NOT_FOUND',
      );
    if (overlay || !centreCovered(target.element, before.screen))
      try {
        const hosts = before.screen.reactHostEvidence;
        const inputs = hosts?.hosts.filter(
          (host) =>
            host.capabilities.fill &&
            (host.testID === target.oracleTestID || host.nativeID === target.oracleTestID),
        );
        if (
          !item.alwaysRetype &&
          deps.fillAlreadySet &&
          target.oracleTestID === item.target.quoted &&
          hosts?.complete &&
          inputs?.length === 1 &&
          !inputs[0].hidden &&
          !inputs[0].disabled &&
          !inputs[0].readOnly &&
          fillHostInside(before.screen, target.oracleTestID, target.element)
        ) {
          let alreadySet = false;
          try {
            alreadySet = await deps.fillAlreadySet(
              target.oracleTestID,
              fillText(item),
              secretFill(item, target.element),
              () => promoteFill(item, target.element.testID ?? target.oracleTestID),
            );
          } catch (error) {
            if (isAbort(error)) throw error;
          }
          if (alreadySet) {
            currentInputs()?.expectEcho(target.element.testID ?? target.oracleTestID, item.input);
            fillMethod = 'already-set';
            emit({
              ...base(item, attempt),
              ref: target.element.ref,
              ...stored({ id: target.oracleTestID }),
              outcome: 'pass',
            });
            return 'typed';
          }
        }
        tap = await tapField(before, target.element, !!overlay, !looked);
        if (tap !== 'looked' && tap.ok) tapped = true;
      } catch (error) {
        if (isAbort(error)) throw error;
        if (error instanceof EvidenceExpired)
          return refuse(`the evidence expired before tapping "${quoted}"`, before.screen);
        throw error;
      }
    if (tap === 'looked') {
      const fresh = await settledCapture(item);
      usable(fresh, item);
      const rebound = bindDispatchIdentity(
        { ...item, kind: 'press' },
        fresh.screen,
        target.element,
      );
      if (!('ref' in rebound))
        return refuse(
          `TARGET_NOT_FOUND: the button around "${quoted}" no longer resolves uniquely`,
          fresh.screen,
          'TARGET_NOT_FOUND',
        );
      return keyboardFallback(
        item,
        attempt,
        fresh,
        { ...target, element: rebound.element },
        scrolled,
        withheld,
        cover,
        true,
      );
    }
    if (tap === RAISED_OVER) return refuseUnderRaised(before.screen);
    if (overlay && tap && !tap.ok)
      return refuse(
        `${tap.error ?? 'LIVE_HIT_UNPROVEN'}${cutterText(overlay)}`,
        before.screen,
        'TARGET_NOT_FOUND',
      );
    if (
      !tap ||
      (!tap.ok && tap.mutation === 'none' && tap.error?.startsWith('FOCUS_TARGET_OCCLUDED:'))
    ) {
      if (scrolled)
        return refuse(
          withheld
            ? (tap?.error ?? '')
            : tap
              ? `${tap.error}; "${quoted}" stayed off screen after one scroll`
              : `"${quoted}" stayed off screen after one scroll: its centre is past the visible area or under the keyboard`,
          before.screen,
          'TARGET_NOT_FOUND',
        );
      const scroll = await mutate(item, before, 'scroll', (context) =>
        deps.scroll(
          clearanceScroll(target.element, before.screen),
          context,
          keyboardClearance(target.element, before.screen),
          clearanceBand(target.element, before.screen),
          true,
        ),
      );
      const afterScroll = await settledCapture(item);
      usable(afterScroll, item);
      const rebound = bindDispatchIdentity(
        { ...item, kind: 'press' },
        afterScroll.screen,
        target.element,
      );
      if (!scroll.ok || !('ref' in rebound))
        return refuse(
          'TARGET_NOT_FOUND: the refused wrapper stayed off screen after one scroll',
          afterScroll.screen,
          'TARGET_NOT_FOUND',
        );
      return keyboardFallback(
        item,
        attempt,
        afterScroll,
        { ...target, element: rebound.element },
        true,
      );
    }
    if (!tap.ok)
      return refuse(
        `${tap.error ?? 'the tap was not dispatched'}; tapping "${quoted}" failed`,
        before.screen,
        tap.ambiguous ? 'TARGET_AMBIGUOUS' : undefined,
      );
    const readyBy = deps.now() + KEYBOARD_READY_MS;
    let after = await settledCapture(item);
    const bound = () => bindFillIdentity(item, after.screen, target.oracleTestID);
    const waitForKeyboard = async (skipWait: boolean, deadline: number) => {
      for (
        let captures = 1;
        !skipWait &&
        after.screen.keyboardVisible !== true &&
        bound()?.kind !== 'strict' &&
        captures < KEYBOARD_READY_CAPTURES &&
        deps.now() < deadline;
        captures += 1
      ) {
        await pause(Math.min(WAIT_POLL_MS, Math.max(0, deadline - deps.now())));
        after = await settledCapture(item);
      }
    };
    await waitForKeyboard(proofMode, readyBy);
    let binding = bound();
    if (binding?.kind === 'strict')
      return { ...binding.strict, observation: after, identity: target.oracleTestID, scrolled };
    let refocused = false;
    if (
      after.screen.keyboardVisible !== true &&
      deps.platform !== 'android' &&
      deps.reactFocused &&
      deps.blurFocusedInput
    ) {
      let focused = false;
      try {
        focused = (await deps.reactFocused(target.oracleTestID)) === true;
      } catch (error) {
        if (isAbort(error)) throw error;
      }
      if (focused) {
        let blurred = false;
        try {
          try {
            await mutate(item, after, 'blur', async (context) => {
              blurred = await deps.blurFocusedInput!(context);
              return { ok: true, proven: false };
            });
          } catch (error) {
            if (
              isAbort(error) ||
              error instanceof EvidenceExpired ||
              error instanceof QaDispatchError
            )
              throw error;
            return refuse(`tapping "${quoted}" raised no keyboard`, after.screen);
          }
          if (!blurred)
            return refuse(
              `tapping "${quoted}" raised no keyboard; the focused field could not be blurred`,
              after.screen,
            );
          let retap: ActResult | 'looked' = 'looked';
          for (let mayLook = true; retap === 'looked'; mayLook = false) {
            after = await settledCapture(item);
            usable(after, item);
            const rebound = bindDispatchIdentity(
              { ...item, kind: 'press' },
              after.screen,
              target.element,
            );
            if (!('ref' in rebound))
              return refuse(
                'TARGET_NOT_FOUND: the focused field no longer resolves uniquely after blur',
                after.screen,
                'TARGET_NOT_FOUND',
              );
            const retryOverlay =
              deps.platform === 'ios' && inferredOverlayCoverage(rebound.element, after.screen);
            if (retryOverlay && (await probeOverlay(item, after, rebound.element)) !== 'hittable')
              return refuse(
                `"${quoted}" ${INFERRED_FILL_UNAVAILABLE}${cutterText(retryOverlay)}`,
                after.screen,
                'TARGET_NOT_FOUND',
              );
            retap = await tapField(after, rebound.element, !!retryOverlay, mayLook);
          }
          if (retap === RAISED_OVER) return refuseUnderRaised(after.screen);
          if (retap.ok) tapped = true;
          if (!retap.ok)
            return refuse(
              `${retap.error ?? 'the tap was not dispatched'}; tapping "${quoted}" failed`,
              after.screen,
              retap.ambiguous ? 'TARGET_AMBIGUOUS' : undefined,
            );
          refocused = true;
          const retryReadyBy = deps.now() + KEYBOARD_READY_MS;
          after = await settledCapture(item);
          await waitForKeyboard(false, retryReadyBy);
          binding = bound();
        } finally {
          deps.note?.(
            `keyboard-refocus ${JSON.stringify({ v: 1, line: item.line, focused: true, blurred, raised: refocused && after.screen.keyboardVisible === true })}`,
          );
        }
      }
    }
    if (binding?.kind === 'strict')
      return { ...binding.strict, observation: after, identity: target.oracleTestID, scrolled };
    if (after.screen.keyboardVisible !== true)
      return refuse(
        refocused
          ? 'focus was reported after the first tap and the keyboard stayed hidden after a blur and a second tap'
          : `tapping "${quoted}" raised no keyboard`,
        after.screen,
      );
    const again = binding?.kind === 'fallback' ? binding.fallback : undefined;
    if (!again)
      return refuse(`the tap on "${quoted}" changed the screen`, after.screen, 'TARGET_NOT_FOUND');
    if (proofMode && !(await focusProven('tap', again.oracleTestID)))
      return refuse(
        `the keyboard was already up and focus on "${quoted}" is not proven`,
        after.screen,
      );
    let entry: ActResult;
    currentInputs()?.expectEcho(again.element.testID ?? again.oracleTestID, item.input);
    try {
      entry = await mutate(
        item,
        after,
        'type',
        (context) =>
          deps.typeFocused!(
            again.element.ref,
            fillText(item),
            again.oracleTestID,
            context,
            proofMode,
            secretFill(item, again.element),
            () => promoteFill(item, again.element.testID ?? again.oracleTestID),
            item.alwaysRetype,
          ),
        Infinity,
        'step',
        () => privacy.didTypeInto(fillText(item), again.element, again.oracleTestID),
      );
    } catch (error) {
      if (isAbort(error)) throw error;
      if (error instanceof EvidenceExpired)
        return refuse(`the evidence expired before typing after tapping "${quoted}"`, after.screen);
      throw error;
    }
    fillMethod = entry.method ?? 'keyboard';
    entry =
      (await stepUpFill(
        item,
        entry,
        again.oracleTestID,
        (screen) => bindFillIdentity(item, screen, again.oracleTestID) !== undefined,
      )) ?? entry;
    if (!entry.ok)
      return refuse(
        `${entry.error ?? 'typing was not dispatched'}; typing after tapping "${quoted}" was not retried`,
        after.screen,
        undefined,
        false,
      );
    await capture(item);
    const reason =
      handlerReason(item, entry) ??
      (entry.proven
        ? undefined
        : (proofMode
            ? focusedReason(quoted)
            : `UNVERIFIED_FILL: typed with the keyboard after tapping "${quoted}"; the field is not an observable native input, so its final value was not validated`) +
          keptNote(entry));
    emit({
      ...base(item, attempt),
      ref: again.element.ref,
      ...stored({ id: again.oracleTestID }),
      outcome: 'pass',
      ...keptCounts(entry),
      ...(reason ? { reason: redact(reason) } : {}),
    });
    return 'typed';
  };
  // Keyboard already up and no tappable target: type only into the field React reports focused.
  const typeIntoProvenFocus = async (
    item: Item & { kind: 'fill' },
    attempt: number,
    before: Observation,
  ): Promise<WalkOutcome | 'typed' | undefined> => {
    const quoted = item.target.quoted!;
    if (!quoted || /^@|^e\d+$/.test(quoted)) return;
    if (
      before.screen.elements.some(
        (e) => e.testID === quoted && (e.secure || e.semantic?.disabled === true),
      )
    )
      return;
    if (!(await focusProven('none', quoted))) return;
    const focused = before.screen.elements.find((element) => element.testID === quoted);
    const privateValue = secretFill(item, focused);
    privacy.concealFallback(
      fillText(item),
      { secure: false, protectedValue: !shownTestPii(item, focused, privateValue) },
      quoted,
    );
    recordMediaLatch(privacy, sequence, deps, line);
    if (item.input === undefined) privateFills.push(item.line);
    let entry: ActResult;
    currentInputs()?.expectEcho(quoted, item.input);
    try {
      entry = await mutate(
        item,
        before,
        'type',
        (context) =>
          deps.typeFocused!(
            quoted,
            fillText(item),
            quoted,
            context,
            true,
            secretFill(item),
            () => promoteFill(item, quoted),
            item.alwaysRetype,
          ),
        Infinity,
        'step',
        () => privacy.didTypeInto(fillText(item), focused, quoted),
      );
    } catch (error) {
      if (isAbort(error)) throw error;
      if (error instanceof EvidenceExpired)
        return failed(
          item,
          attempt,
          `the evidence expired before typing into "${quoted}"; nothing was typed`,
          before.screen,
          undefined,
        );
      throw error;
    }
    fillMethod = entry.method ?? 'keyboard';
    entry =
      (await stepUpFill(
        item,
        entry,
        quoted,
        (screen) =>
          !screen.elements.some(
            (e) => e.testID === quoted && (e.secure || e.semantic?.disabled === true),
          ),
      )) ?? entry;
    if (!entry.ok)
      return failed(
        item,
        attempt,
        `${entry.error ?? 'typing was not dispatched'}; typing into "${quoted}" was not retried`,
        before.screen,
        undefined,
      );
    await capture(item);
    const reason =
      handlerReason(item, entry) ??
      (entry.proven ? undefined : focusedReason(quoted) + keptNote(entry));
    emit({
      ...base(item, attempt),
      ...stored({ id: quoted }),
      outcome: 'pass',
      ...keptCounts(entry),
      ...(reason ? { reason: redact(reason) } : {}),
    });
    return 'typed';
  };
  // The login block walks with this walk's privacy, so its typed values stay masked.
  let loginReplayed = false;
  // The item whose recovery withheld an app dismissal because a planned press opened the screen.
  let pressVetoed: Item | undefined;
  // The veto recovery reported on its latest read of this item; a dismissal record on the line does not hide it.
  let recoveryVeto: { item: Item; veto: InterruptionDiagnostic['veto'] } | undefined;
  // Explanations are local to this attempt, never part of the receipt or structured event.
  // `reread`: the step decides on a complete read taken after recovery's, so the clause leaves that read's
  // own findings standing.
  let interruptionWithheld: { item: Item; clause: string; reread?: boolean } | undefined;
  // `✓ "X" is not on screen`. It reads the screen until absence holds on one unchanged read of the intended screen
  // for ABSENCE_SETTLE_MS, inside the literal check's allowance, with or without recovery enabled. No recovery runs
  // for it: dismissing an in-app interruption could close the very surface the line says is gone.
  const absenceCheck = async (
    item: Extract<Item, { kind: 'check' }>,
  ): Promise<WalkOutcome | undefined> => {
    const anchor = absenceAnchor(block.items, item);
    const startedAt = deps.now();
    const deadline = startedAt + WAIT_BUDGET_MS;
    let evidence: AbsenceEvidence | undefined;
    let last: Observation | undefined;
    // The first read of the current run of absent reads of one unchanged screen.
    let settling: { since: number; signature: string } | undefined;
    let incomplete: NativeSnapshotIncomplete | undefined;
    let stalled = false;
    let reads = 0;
    resolvedBy = 'exact';
    try {
      // The poll count bounds the loop too, so a clock that does not advance cannot hold it open.
      for (let polls = 0; polls <= WAIT_BUDGET_MS / WAIT_POLL_MS; polls += 1) {
        if (polls > 0) {
          const pauseMs = Math.min(WAIT_POLL_MS, deadline - deps.now());
          if (pauseMs <= 0) break;
          await pause(pauseMs);
        }
        if (deps.now() >= deadline) break;
        reads += 1;
        let read: Observation;
        try {
          // React's per-host text comes with the read, so text iOS hides from accessibility still counts.
          read = await captureOnce(
            undefined,
            false,
            false,
            'modal',
            deadline,
            undefined,
            false,
            item.text,
          );
        } catch (error) {
          if (!(error instanceof NativeSnapshotIncomplete)) throw error;
          sequence.captureUnknown = true;
          incomplete = error;
          evidence = { verdict: 'unsure', cause: 'incomplete' };
          settling = undefined;
          continue;
        }
        incomplete = undefined;
        last = read;
        evidence = absenceEvidence(
          read.screen,
          item.text,
          anchor,
          deps.releaseApp ? 'unavailable' : 'required',
          deps.platform,
          deps.platform === 'android',
        );
        if (evidence.verdict !== 'absent') {
          settling = undefined;
          continue;
        }
        const signature = screenSignature(read.screen);
        if (settling?.signature !== signature) {
          settling = { since: read.timing.startedAt, signature };
          continue;
        }
        if (read.timing.completedAt - settling.since < ABSENCE_SETTLE_MS) continue;
        implicitWaitMs = deps.now() - startedAt;
        const shot = await shoot(item);
        const pending = sequence.unverifiedDraw;
        // Text already gone before the strokes says nothing about them: only text seen on the
        // anchored screen the first stroke was sent against, and gone now, proves the draw.
        if (
          pending?.proving === item.line &&
          !pending.notProven &&
          (!pending.before ||
            absenceEvidence(
              pending.before,
              item.text,
              anchor,
              deps.releaseApp ? 'unavailable' : 'required',
            ).verdict !== 'present')
        ) {
          // Value-free: the target may be a private value the CLI cannot mask in the receipt.
          const message = `this check's text was not proven on screen before the unverified draw on line ${pending.line}, so its absence cannot prove the draw`;
          pending.notProven = message;
          emit({
            ...base(item, 1),
            ...(shot ? { screenshot: shot } : {}),
            outcome: 'fail',
            reason: `DRAW_NOT_PROVEN: ${message}`,
          });
          return undefined;
        }
        emit({ ...base(item, 1), ...(shot ? { screenshot: shot } : {}), outcome: 'pass' });
        return undefined;
      }
    } catch (error) {
      if (!(error instanceof CaptureDeadline)) throw error;
      // The allowance's own last read is usually cut. A pass needs a read a poll after the sighting and another
      // ending the settle window after that read's start, so with less time left the sighting still fails the
      // check; with more, the cut read hid a pass that could have fit, whatever the reads took.
      if (
        evidence?.verdict === 'present' &&
        last &&
        deadline - last.timing.completedAt >= WAIT_POLL_MS + ABSENCE_SETTLE_MS
      )
        stalled = true;
    } finally {
      implicitWaitMs = deps.now() - startedAt;
    }
    if (incomplete) throw incomplete.withReads(reads, Math.round(implicitWaitMs));
    const screen = last?.screen ?? latest;
    const shot = last ? await shoot(item, screen.front !== 'app') : undefined;
    if (evidence?.verdict === 'present' && !stalled)
      return judged(
        failed(
          item,
          1,
          `"${item.text}" is still on screen ${ABSENCE_MATCH[evidence.via]} after the check's ${WAIT_BUDGET_MS / 1000} s allowance`,
          screen,
          shot,
        ),
        screen,
      );
    const why = absenceUnsure(item.text, evidence, screen.front, anchor, privacy);
    return withSuggestion(
      failed(item, 1, why, screen, shot),
      absenceUnsureNext(evidence, clearFront(screen.front)),
    );
  };
  // Whether the shown keyboard alone explains a finished miss, by the last admitted read. It makes no
  // capture, judgment or runner call, and is asked only once the verdict stands.
  const keyboardMissOf = (item: Item): KeyboardMiss | undefined => {
    const read = literalReportRead;
    if (!read || (item.kind === 'check' && (!item.literal || item.absent))) return undefined;
    const interruption = interruptions.get(item.line);
    if (
      (interruptionWithheld?.item === item && !interruptionWithheld.reread) ||
      pressVetoed === item ||
      (interruption &&
        (interruption.outcome !== 'vetoed' || interruption.provenance === 'ownership'))
    )
      return undefined;
    const otherwiseCovered = (element: Element, withoutKeyboard: Screen) =>
      behindAppAlert(element, read) ||
      centreCovered(element, withoutKeyboard) ||
      'owner' in coverOwner(element, read);
    try {
      if (item.kind === 'check')
        return literalEvidence(read, item.text, 'contains').verdict === 'fail'
          ? soleKeyboardMiss(read, item.text, 'contains', [], otherwiseCovered)
          : undefined;
      if (item.kind !== 'wait') return undefined;
      const { target } = item;
      const hits = captured.get(read)?.overlayHits;
      if (
        target.quoted === undefined ||
        targetEvidence(target, read, hits) !== 'fail' ||
        presenceMiss(target, read, hits)?.duplicateId
      )
        return undefined;
      const named =
        target.exact === 'text'
          ? []
          : idIdentities(target.quoted, read).map(({ element }) => element);
      return soleKeyboardMiss(read, target.quoted, 'equals', named, otherwiseCovered);
    } catch {
      // The explanation is optional; the verdict stands without it.
      return undefined;
    }
  };
  // Android: says so when the privacy rule masked the labels a failed literal check could have matched.
  const nameMaskedLabels = (
    outcome: WalkOutcome,
    item: Extract<Item, { kind: 'check' }>,
  ): WalkOutcome => {
    const read = literalReportRead;
    if (deps.platform !== 'android' || !outcome.failure || !read) return outcome;
    try {
      if (privacy.textWithheld(read) === undefined) return outcome;
      const target = { phrase: item.text, quoted: item.text, exact: 'text' as const };
      deps.targetMiss?.(
        targetMissDiagnostic(target, read, item.line, false, privacy, 'wait', true),
      );
      return {
        ...outcome,
        failure: {
          ...outcome.failure,
          seen: [
            ...segments(outcome.failure.seen),
            '; candidate labels are masked by the privacy rule',
          ],
        },
      };
    } catch {
      // Diagnosis is optional. The existing verdict and recovery path already finished.
      return outcome;
    }
  };
  const optInWithheldClauses: Record<OptInWithheld, string> = {
    'private-or-unreadable-text':
      '; the opt-in text is private or unreadable, so nothing was dismissed',
    'consent-wording': '; the screen contains consent wording, so nothing was dismissed',
    'plan-names-control': '; the plan names a control on this screen, so nothing was dismissed',
    'react-control-in-front':
      '; a React control is not proven behind the presented modal, so nothing was dismissed',
    'tap-record-unknown': '; the previous tap record is unknown, so nothing was dismissed',
    'tap-was-answer': '; the previous tap was an opt-in answer, so nothing was dismissed',
    'same-control-before-tap':
      '; an opt-in control was present before the previous tap, so nothing was dismissed',
    'controls-unproven':
      '; the control evidence is incomplete or unknown, so nothing was dismissed',
    'not-an-opt-in': '; the screen is not a strict permission opt-in, so nothing was dismissed',
  };
  // Runs a support walk for the current item. Its rows join this walk's as they were emitted; a mocked
  // walk also keeps them when the support walk throws, because its lost line is reported after them.
  const walkSupport = async (
    support: Block,
    walking: WalkerDeps,
    options: WalkOptions,
  ): Promise<WalkOutcome> => {
    const own: WalkRow[] = [];
    let taken = 0;
    let keep = isMockWalk();
    try {
      const nested = await walkBlock(
        support,
        {
          ...walking,
          screenshot: (name) => {
            taken += 1;
            return deps.screenshot(name);
          },
        },
        shots,
        typed,
        privacy,
        sequence,
        { ...options, origin: 'support', recover: false, parent: operationFor(line), rows: own },
      );
      keep = true;
      return nested;
    } finally {
      if (keep) {
        shots += taken;
        separateRowOperations(own);
        rows.push(...own);
      }
    }
  };
  const replayLogin = async (next: Item) => {
    const login = deps.login?.block;
    if (!login) {
      if (currentInputs()?.hasInputs) {
        try {
          deps.loginOutcome?.('fail');
        } catch {
          // Diagnostics cannot change login recovery.
        }
      }
      return 'fail' as const;
    }
    loginReplayed = true;
    loginsBegun.add(next);
    sequence.window = undefined;
    sequence.plannedPress = undefined;
    pressVetoed = undefined;
    // The plan's own unverified draw waits for this item outside the login, and a draw inside the
    // login is proven inside it, so neither can settle or clear the other.
    const planDraw = sequence.unverifiedDraw;
    // Read through a function: the assignment below would otherwise narrow the field to undefined
    // past the nested walk that sets it.
    const drawPending = (): WalkSequence['unverifiedDraw'] => sequence.unverifiedDraw;
    sequence.unverifiedDraw = undefined;
    let nested: WalkOutcome;
    let loginDraw: WalkSequence['unverifiedDraw'];
    try {
      // Walk mode: a stale stored selector fails the login instead of asking for a re-walk.
      nested = await walkSupport(
        login,
        { ...deps, captureScreen },
        {
          login: true,
          nextBlockItem: () => next,
          ...(frontOp ? { frontOperation: frontOp } : {}),
        },
      );
    } finally {
      loginDraw = drawPending();
      sequence.unverifiedDraw = planDraw;
    }
    // A login draw's refusal names the block and its own line, which is not the plan's.
    if (nested.refusal?.code === 'DRAW_NOT_PROVEN' && nested.failure)
      return {
        refuse: {
          code: nested.refusal.code,
          message: `${LOGIN_DRAW_NOT_PROVEN}${nested.failure.step}: ${nested.refusal.message}`,
          remedy: 'login-draw' as const,
        },
      };
    if (nested.refusal)
      return {
        refuse: nested.refusal,
        // The CLI picks a drawing's next action by its subreason.
        ...(nested.refusal.code.startsWith('DRAW_')
          ? { subreason: nested.failure?.subreason, cause: 'saved_login' as const }
          : {}),
      };
    if (!nested.failure && loginDraw) {
      const message = `${LOGIN_DRAW_NOT_PROVEN}${loginDraw.line}: the block ended before a step of its own proved the unverified draw on this line`;
      return { refuse: { code: 'DRAW_NOT_PROVEN', message, remedy: 'login-draw' as const } };
    }
    if (nested.failure)
      return {
        fail:
          asPressRetryReason(nested.failure.subreason) && typeof nested.failure.seen === 'string'
            ? `${LOGIN_BLOCK_FAILED}${nested.failure.seen}`
            : [LOGIN_BLOCK_FAILED, ...segments(nested.failure.seen)],
        ...nestedSubreason(nested),
        cause:
          nested.failure.cause === 'keyboard_closed_first'
            ? ('saved_login_keyboard_closed_first' as const)
            : ('saved_login' as const),
        // These fixed edits are about the login block's target, not the interrupted step's: the prefix says so, and
        // the interrupted step gets no keyboard-covered subreason.
        ...(isHiddenInPlaceSuggestion(nested.failure.suggestion) ||
        SAVED_LOGIN_ADVICE.has(nested.failure.suggestion) ||
        nested.failure.subreason === 'keyboard-covered'
          ? { suggestion: `in the saved login block: ${nested.failure.suggestion}` }
          : {}),
      };
    if (!sequence.planPassed) {
      privacy.startWindow(line);
      if (deps.videoPolicy === 'non-strict') {
        const cause = screenshotLatch(privacy, deps);
        sequence.screenshots = cause ? { cause, line, count: 0 } : undefined;
      }
      if (sequence.latch) {
        sequence.latch.windowLine = privacy.windowLatched() ? line : undefined;
        const cause = privacy.secretWindowLatched();
        sequence.latch.secretWindow = cause ? { cause, line } : undefined;
      }
      sequence.window = { fromMs: deps.now(), typed: typed.length };
    }
    // The app's next screen is loading again, as after launch.
    sequence.launchWait = true;
    stepDispatched = false;
    return 'pass' as const;
  };
  // The first Tap or Fill after launch may outrun the first screen: poll for its exact target, before any dispatch.
  // tap (the allowance a Tap or Open link armed): the poll reads the app alone. A read with any other front ends it
  // with 'left-app', and so does the overlay error of a step that started no mutation while no overlay was accepted
  // before. stored (a saved first Tap's own selector): the poll reads the app alone and ends on the first read with
  // another front; only the whole stored test id or label matches, and an overlay keeps its own refusal. handed (the
  // launch allowance of a saved step's re-walk): a launch wait that ends on that step's stored selector alone.
  const launchTarget = async (
    item: Item & { kind: 'press' | 'fill' },
    deadline: number,
    mode: 'launch' | 'tap' | 'stored' = 'launch',
    handed?: LaunchWait['stored'],
  ): Promise<Observation | 'left-app' | undefined> => {
    const tap = mode === 'tap';
    const sought = mode === 'stored' ? item : handed?.item;
    const startedAt = deps.now();
    let lastRead = handed?.lastRead;
    // The last read, while only React lists a Fill's field and the keyboard cannot reach it: the step refuses such
    // a field, so the wait goes on. A login screen beside that field still ends the wait, so the login starts no
    // later for it.
    let reactOnly: Observation | undefined;
    const ranOut = (): Observation | undefined => {
      waitEnd = lastRead;
      return reactOnly;
    };
    try {
      // The poll count bounds the wait too, so a clock that does not advance cannot hold it open.
      for (let polls = 0; polls <= WAIT_BUDGET_MS / WAIT_POLL_MS; polls += 1) {
        // captureOnce refuses to start at or after the deadline.
        const observation = await captureOnce(
          item,
          false,
          false,
          'resolve',
          deadline,
          undefined,
          true,
        );
        if (mode !== 'launch' && observation.screen.front !== 'app') return 'left-app';
        lastRead = observation.screen;
        // Kept as it arrives: a runner restart may leave the wait no time for another read.
        if (handed) handed.lastRead = lastRead;
        reactOnly = undefined;
        if (
          sought
            ? storedMatch(observation.screen, sought)
            : exactIdentities(observation.screen, item.target, item.kind).some(
                ({ element }) =>
                  item.kind === 'fill' ||
                  (item.target.exact !== 'text' && element.testID === item.target.quoted) ||
                  (item.target.exact !== 'id' && element.label === item.target.quoted),
              ) ||
              (mode === 'launch' && asPromptSpells(item, observation.screen, deps.platform))
        ) {
          if (
            item.kind !== 'fill' ||
            loginShows(observation.screen) ||
            exactIdentities(observation.screen, (sought ?? item).target, 'fill').some(
              ({ tag }) => tag !== 'react-only',
            ) ||
            (await keyboardReaches(item, observation.screen))
          )
            return await enrichLabelProvenance(observation, item, deadline);
          reactOnly = observation;
        }
        const left = deadline - deps.now();
        if (left <= 0) return ranOut();
        await pause(Math.min(WAIT_POLL_MS, left));
      }
      return ranOut();
    } catch (error) {
      if (error instanceof CaptureDeadline) return ranOut();
      // An overlay after a mutation of this item, or after a post-action overlay was accepted earlier in the
      // run, keeps its own terminal refusal.
      if (tap && error instanceof ResolutionError && error.code === 'DEV_REDBOX_NO_SAFE_DISMISS')
        return 'left-app';
      throw error;
    } finally {
      implicitWaitMs = deps.now() - startedAt;
    }
  };
  // At most two interruption recoveries per item, for distinct interruptions; overlay dismissals have a separate bound.
  const recovery = async (
    item: Item,
    attempt: number,
    reason: string,
    until?: number,
    proof?: InterruptionProof,
    // Set only by a caller that reads the screen again before it decides: recovery's own read then
    // reports here that it could not finish, instead of ending the step.
    unread?: (error: NativeSnapshotIncomplete | ResolutionError) => void,
    // A withheld touch needs only its prompt answered: with the app back in front, nothing of it is pressed.
    dialogOnly = false,
  ): Promise<'retry' | 'accepted' | WalkOutcome | undefined> => {
    const remembered = recovered.get(item);
    const lateLogin = loginSeen.has(item) && !loginsBegun.has(item);
    const handled = handledFor.get(item) ?? [];
    const first = !lateLogin ? remembered : handled.length < 2 ? handled[0] : null;
    if (opts.recover === false || !deps.hideDevMenu) return undefined;
    recovered.set(item, null);
    loginReplayed = false;
    let fresh: Observation;
    const captureDeadline = latest.front === 'dev-redbox' ? itemDeadline : until;
    try {
      fresh =
        captureDeadline === undefined
          ? await capture(undefined, true, true)
          : await captureOnce(undefined, true, true, 'resolve', captureDeadline);
    } catch (error) {
      if ((item.kind === 'wait' || unread) && error instanceof NativeSnapshotIncomplete) {
        sequence.captureUnknown = true;
        if (unread) {
          interruptionWithheld = {
            item,
            clause: '; recovery could not read the whole screen, so nothing was dismissed',
            reread: true,
          };
          unread(error);
        }
        return undefined;
      }
      if (error instanceof CaptureDeadline) return undefined;
      if (
        (!deps.presenceUnavailable && !unread) ||
        !(error instanceof ResolutionError) ||
        error.code !== 'SCREEN_EVIDENCE_INCOMPLETE'
      )
        throw error;
      try {
        deps.note?.('recovery-skipped=presence-unavailable');
      } catch {
        /* Diagnostics cannot change recovery. */
      }
      interruptionWithheld = {
        item,
        clause:
          "; recovery could not read the screen's presence evidence, so nothing was dismissed",
        reread: unread !== undefined,
      };
      unread?.(error);
      return undefined;
    }
    // A read made for this Wait like any poll of it, and it may be the only one that shows the words.
    seePartial(item, fresh.screen);
    if (dialogOnly && fresh.screen.front !== 'dialog') return undefined;
    if (fresh.screen.front === 'dev-redbox') {
      // An overlay dismissal never spends the step's interruption recovery.
      if (remembered === undefined) recovered.delete(item);
      else recovered.set(item, remembered);
      return devErrorRecovery(item, attempt, fresh, itemDeadline);
    }
    // The person has the app until the limit ends: a prompt may be their tap's own, and a recovery would
    // start a second full limit. A phone's read-only recovery only names the prompt.
    if (item.kind === 'wait' && item.person !== undefined && !deps.readOnly)
      return fresh.screen.front === 'dialog' && deps.now() >= itemDeadline!
        ? failed(
            item,
            attempt,
            `${reason}; a system prompt was in front when the time ran out, and QaReN left it for the person`,
            fresh.screen,
            await shoot(item),
          )
        : undefined;
    // A system alert the plan's next step answers is the author's, not recovery's.
    const next = block.items[block.items.indexOf(item) + 1];
    if (navigating && fresh.screen.front === 'dialog')
      throw new ResolutionError(
        deps.readOnly
          ? { refuse: IOS_OWNER_PROMPT_REFUSAL.code, reason: IOS_OWNER_PROMPT_REFUSAL.message }
          : NAVIGATION_ONLY_DIALOG,
      );
    // Declining it as any other prompt would let the plan pass with a link that never reached the app. A dialog
    // step answers it with the plan's own action.
    const asked = linkQuestionOf(fresh.screen);
    if (sequence.linkUnasked !== undefined && asked && item.kind !== 'dialog') {
      if (asked === 'own') await cancelLinkQuestion(item, fresh, deps.linkSession!);
      const message = linkAskedLate(sequence.linkUnasked);
      return {
        ...failed(item, attempt, message, fresh.screen, undefined),
        refusal: refuseItem(item, {
          code: LINK_NOT_DELIVERED,
          message,
          remedy: 'link-asked-late',
        }),
      };
    }
    if (fresh.screen.front === 'dialog' && next?.kind === 'dialog') return undefined;
    const declinedPrompts = (sequence.declinedPrompts ??= new Set());
    // A dialog step answers with its own action, so only other steps decline by default.
    const prompt =
      fresh.screen.front === 'dialog' && item.kind !== 'dialog'
        ? promptSignature(fresh.screen)
        : undefined;
    if (prompt !== undefined && declinedPrompts.has(prompt))
      return failed(
        item,
        attempt,
        redact(
          `${reason}; the app asked again after recovery declined it; answer it with a dialog step`,
        ),
        fresh.screen,
        await shoot(item),
      );
    const askedAgain = (outcome: WalkOutcome, decline: string): WalkOutcome => {
      if (outcome.failure) {
        const after = sequence.plannedPress?.line;
        const where = after !== undefined ? `after line ${after}` : `before line ${item.line}`;
        // A continued check cannot mask a label the earlier check learned, so it names the control by role.
        outcome.failure.suggestion = privacy.screensWithheld
          ? `Add a step ${where} that taps the decline control.`
          : redact(`Add a step ${where}: Tap "${decline}".`);
      }
      return outcome;
    };
    if (first === null && !lateLogin) return undefined;
    if (first != null) {
      if (fresh.screen.front !== 'dialog' && fresh.screen.front !== 'app') return undefined;
      if (
        fresh.screen.front === 'app' &&
        fresh.screen.elements.some(
          (e) =>
            !e.offscreen &&
            (`app ${e.label}` === first ||
              (interruptions.get(item.line)?.afterPlannedPress === true &&
                first.startsWith('app ') &&
                e.label !== undefined &&
                normaliseLabel(e.label) === normaliseLabel(first.slice(4)))),
        )
      ) {
        const repeated = returnedOptIn(fresh.screen, sequence.declinedOptIns);
        if (repeated !== undefined)
          return askedAgain(
            failed(item, attempt, OPT_IN_ASKED_AGAIN, fresh.screen, await shoot(item)),
            repeated,
          );
        return failed(
          item,
          attempt,
          'the app interruption did not disappear',
          fresh.screen,
          await shoot(item),
        );
      }
    }
    const remainingItems = block.items.slice(block.items.indexOf(item) + 1);
    const laterTargets = [
      ...remainingItems.flatMap((remaining) => {
        const target = recoveryTarget(remaining);
        if (!target) return [];
        // A line in words may still need the control it was saved with, so that one keeps a prompt up too.
        return remaining.stored ? [target, { ...target, ...exact(remaining.stored) }] : [target];
      }),
      ...(opts.laterTargets ?? []),
    ];
    // Protection and the current target's metadata are re-read on every screen they are judged on.
    const targetsFor = (screen: Screen): RecoveryTarget[] => {
      const surface = sequence.plannedPress;
      if (surface && surfaceGone(screen, surface)) sequence.plannedPress = undefined;
      const press = sequence.plannedPress;
      return [
        {
          ...(recoveryTarget(item) ?? { phrase: '' }),
          ...(press
            ? { afterPlannedPress: true, ...(press.record ? { pressRecord: press.record } : {}) }
            : {}),
          ...(sequence.declinedOptIns ? { declinedOptIns: sequence.declinedOptIns } : {}),
        },
        ...laterTargets,
      ];
    };
    let planTargets = targetsFor(fresh.screen);
    // Both dismissals are spent, so only a login that nothing covers may still start.
    if (
      first === null &&
      (fresh.screen.front !== 'app' ||
        dismissCandidate(fresh.screen, planTargets, undefined, proof) !== undefined)
    )
      return undefined;
    recoveryVeto = undefined;
    if (interruptions.get(item.line)?.outcome !== 'dismissed') interruptions.delete(item.line);
    const interruptionRejected = (record: InterruptionDiagnostic, observation?: number) => {
      recoveryVeto = { item, veto: record.veto };
      if (record.veto === 'previous-plan-press') pressVetoed = item;
      if (record.veto === 'previous-plan-press' && record.optInWithheld)
        interruptionWithheld = { item, clause: optInWithheldClauses[record.optInWithheld] };
      else if (record.veto === 'no-candidate' && sequence.plannedPress && record.appAlert)
        interruptionWithheld = {
          item,
          clause:
            "; the app's own alert is in front, and only a plan step answers it, so nothing was dismissed",
        };
      else if (
        record.veto === 'no-candidate' &&
        sequence.plannedPress &&
        record.elements.some(
          ({ failed }) => failed === 'not-visible' || failed === 'press-not-supported',
        )
      )
        interruptionWithheld = {
          item,
          clause:
            '; a decline control is in front, but its visibility or press evidence could not be proven, so nothing was dismissed',
        };
      const behind = record.targetIndex === undefined ? undefined : planTargets[record.targetIndex];
      if (interruptions.get(item.line)?.outcome !== 'dismissed')
        interruptions.set(item.line, {
          considered: true,
          outcome: 'vetoed',
          veto: record.veto,
          ...(record.provenance ? { provenance: record.provenance } : {}),
          ...(behind?.line !== undefined ? { targetLine: behind.line } : {}),
          ...(behind?.kind ? { targetKind: behind.kind } : {}),
          soleDecline: record.soleDecline,
        });
      try {
        deps.note?.(
          `interruption-rejected=${JSON.stringify({ line: item.line, ...(observation === undefined ? {} : { observation }), ...record })}`,
        );
        deps.interruptionRejected?.({
          kind: 'interruption-rejected',
          line: item.line,
          veto: record.veto,
          ...(record.targetIndex === undefined ? {} : { targetIndex: record.targetIndex }),
          exactDeclineCount: record.exactDeclineCount,
        });
      } catch {
        /* Diagnostics cannot change recovery. */
      }
    };
    let interruptionShot: string | undefined;
    let dialogAct: ActResult | undefined;
    let declineAttempted = false;
    let dismissStarted = false;
    let declineDispatched = false;
    // The read-back after a dispatched decline: what is on screen once the press has run.
    let afterDecline: Screen | undefined;
    let declineCentreY: number | undefined;
    let optInDecided: OptInDecision | undefined;
    let loginMissing = false;
    const result = await recover(
      fresh.screen,
      {
        // Navigation-only mode recovers like a phone: it reads, and sends no answer, decline or sign-in.
        readOnly: deps.readOnly === true || navigating,
        hideDevMenu: deps.hideDevMenu,
        interruptionDiagnostic: (record) => interruptionRejected(record, fresh.id),
        dialog: async () => {
          declineAttempted = true;
          recoveries += 1;
          return (dialogAct = await mutate(
            item,
            fresh,
            'dialog',
            (context) => deps.dialog(item.kind === 'dialog' ? item.action : 'dismiss', context),
            Infinity,
            'recovery',
          ));
        },
        ...(deps.login && (first === undefined || lateLogin)
          ? {
              replayLogin: async () => {
                const replayed = await replayLogin(item);
                loginMissing = replayed === 'fail';
                return loginMissing ? { fail: LOGIN_BLOCK_MISSING } : replayed;
              },
            }
          : {}),
        dismiss: async (label, optIn) => {
          optInDecided = optIn;
          if (deps.interruptionVeto && !unreadSecure()) {
            const mask = privacy.maskForModel(privacy.modelValues(), [
              planLineText(item),
              ...fresh.screen.visibleText,
            ]);
            const answers = await judge.ask(
              {
                step: mask.apply(planLineText(item)),
                elements: fresh.screen.elements.map((e) => mask.describeElement(e, describe)),
              },
              { interruption: INTERRUPTION_QUESTION },
              'walk',
              observationDeadline(fresh.timing),
            );
            if (checkVerdict(INTERRUPTION_QUESTION, answers.interruption) !== 'pass')
              return {
                refuse: {
                  code: 'INTERRUPTION_VETOED',
                  message: 'the app interruption dismissal was vetoed; nothing was tapped',
                },
              };
          }
          dismissStarted = true;
          interruptionShot = await shoot(item);
          declineAttempted = true;
          recoveries += 1;
          const support: Block = {
            slug: '@interruption',
            title: 'Dismiss interruption',
            planHash: '',
            items: [
              {
                kind: 'press',
                target: { quoted: label, phrase: label, exact: 'text' },
                line: item.line,
                raw: `Tap "${label}"`,
                source: 'grammar',
              },
            ],
          };
          let dispatched = false;
          let observed: Screen | undefined;
          const nested = await walkSupport(
            support,
            {
              ...deps,
              captureScreen: async (options) => {
                const screen = await captureScreen({ ...options, platformPresence: true });
                if (!dispatched) {
                  observed = screen;
                  planTargets = targetsFor(screen);
                  const candidate = dismissCandidate(
                    screen,
                    planTargets,
                    (record) => interruptionRejected(record),
                    proof,
                  );
                  if (
                    !candidate ||
                    'refuse' in candidate ||
                    'repeated' in candidate ||
                    candidate.label !== label
                  )
                    throw new ResolutionError({
                      refuse: 'INTERRUPTION_CHANGED',
                      reason:
                        'the interruption or plan targets changed before dispatch; nothing was tapped',
                    });
                  optInDecided = optInDecision(screen, candidate);
                }
                return screen;
              },
              press: async (ref, context) => {
                if (dispatched)
                  throw new ResolutionError({
                    refuse: 'INTERRUPTION_NOT_DISPATCHED',
                    reason: 'the decline control was already attempted; it was not retried',
                  });
                dispatched = true;
                const control = observed?.elements.find((e) => e.ref === ref);
                const frame = control && elementFrame(control);
                // Android frames are pixels; the receipt is in points like iOS.
                declineCentreY = frame
                  ? (frame.y + frame.height / 2) / (observed?.pointScale ?? 1)
                  : undefined;
                const result = await deps.press(ref, context);
                declineDispatched = result.executed !== false && result.mutation !== 'none';
                if (!result.ok || result.executed === false) {
                  observeRowSettle(result);
                  throw new ResolutionError({
                    refuse: 'INTERRUPTION_NOT_DISPATCHED',
                    reason:
                      'the decline control was not dispatched successfully; it was not retried',
                  });
                }
                return result;
              },
            },
            { singleAttempt: true },
          );
          if (nested.refusal) return { refuse: nested.refusal };
          if (nested.failure) return { fail: nested.failure.seen, ...nestedSubreason(nested) };
          const after = (await capture()).screen;
          afterDecline = after;
          const gone = (text: string): boolean =>
            literalEvidence(after, text, 'equals').verdict === 'fail' &&
            !after.elements.some((e) => !e.offscreen && e.label === text);
          if (!optInDecided?.afterPlannedPress) return gone(label) ? 'pass' : 'fail';
          const normalizedText = new Set(
            [
              ...after.visibleText,
              ...(after.labelText ?? []),
              ...(after.unresolvedText ?? []),
              ...after.elements.flatMap((e) => (!e.offscreen && e.label ? [e.label] : [])),
            ].map(normaliseLabel),
          );
          const optInGone = (text: string): boolean =>
            gone(text) && !normalizedText.has(normaliseLabel(text));
          // Both controls must be gone on a complete capture; a surviving accept is never retried.
          return completeCapture(after) && optInGone(label) && optInGone(optInDecided.accept)
            ? 'pass'
            : {
                fail: 'the permission opt-in was still in front after its decline; it was not retried',
              };
        },
      },
      deps.login?.marker,
      planTargets,
      proof,
    ).catch((error: unknown) => {
      if (error instanceof AppProcessGoneError) {
        appProcessLost('app-process-gone');
        throw processChanged();
      }
      throw error;
    });
    // The dismissal reached its dispatch phase, or Jev vetoed it just before.
    const dismissing =
      dismissStarted ||
      (result && 'refuse' in result && result.refuse.code === 'INTERRUPTION_VETOED');
    const declined: InterruptionReceipt['outcome'] | undefined = !result
      ? undefined
      : 'handled' in result
        ? result.handled === 'interruption'
          ? 'dismissed'
          : undefined
        : 'refuse' in result && result.refuse.code === 'INTERRUPTION_AMBIGUOUS'
          ? 'ambiguous'
          : dismissing
            ? // A dispatched decline whose effect or disappearance was not proven, or none was sent.
              declineDispatched
              ? 'did-not-disappear'
              : 'not-dispatched'
            : undefined;
    if (declined)
      interruptions.set(item.line, {
        considered: true,
        soleDecline: soleDecline(fresh.screen),
        // A pre-dispatch recheck's veto, target line and screen facts explain why nothing was sent.
        ...(declined === 'not-dispatched' ? interruptions.get(item.line) : {}),
        outcome: declined,
        ...(declined === 'did-not-disappear' && declineCentreY !== undefined
          ? { pressCentreY: declineCentreY }
          : {}),
        ...(result && 'handled' in result && result.screenClass
          ? { screenClass: result.screenClass }
          : {}),
        ...(optInDecided?.afterPlannedPress
          ? { screenClass: 'permission-opt-in', afterPlannedPress: true }
          : {}),
      });
    if (optInDecided?.afterPlannedPress && declineDispatched)
      (sequence.declinedOptIns ??= new Set()).add(optInDecided.signature);
    if (!result) return undefined;
    if ('handled' in result && !declineAttempted) recoveries += 1;
    if ('handled' in result) {
      interruptionWithheld = undefined;
      if (prompt !== undefined && result.handled === 'dialog') declinedPrompts.add(prompt);
      const signature =
        result.handled === 'dialog'
          ? `dialog ${promptSignature(fresh.screen)}`
          : result.handled === 'interruption'
            ? `app ${result.label}`
            : result.handled;
      if (result.handled !== 'login') handledFor.set(item, [...handled, signature]);
      // A dialog step answers with its own action, so it never gets a second, decline-only recovery.
      if (
        first === undefined &&
        item.kind !== 'dialog' &&
        (result.handled === 'dialog' || result.handled === 'interruption')
      )
        recovered.set(item, signature);
      // Counted from the decision taken at dispatch, which the re-check refreshes.
      if (result.handled === 'interruption' && optInDecided)
        (sequence.optInDeclines ??= []).push({
          line: item.line,
          afterPlannedPress: optInDecided?.afterPlannedPress === true,
        });
      // The recovery acted on the device, so a later selector miss is not a pre-mutation re-walk.
      mutationStarted = true;
      dispatchedOn = fresh.id;
      const proof = result.handled === 'dialog' ? dialogAct?.dialog : undefined;
      if (proof)
        deps.note?.(
          `dialog-tap ${JSON.stringify({ v: 1, line: item.line, label: proof.label, rect: proof.rect })}`,
        );
      emit({
        ...base(item, attempt),
        outcome: 'retry',
        ...(interruptionShot ? { screenshot: interruptionShot } : {}),
        ...(proof ? { dialog: proof } : {}),
        reason: redact(
          `${reason}; recovered: ${
            optInDecided?.afterPlannedPress && result.label
              ? `declined a permission opt-in that followed the plan's own tap (${FIXED_CONTROL_WORDS.has(result.label) ? result.label : 'the decline control'})`
              : result.label
                ? `dismissed ${SCREEN_CLASS_NAMES[result.screenClass ?? 'app']} with ${result.label}`
                : result.handled
          }; retrying the step once`,
        ),
      });
      const budget = stepBudgets.get(operationFor(item.line))!;
      if (budget.deadline !== undefined) {
        const startedAt = deps.now();
        budget.deadline += startedAt - budget.startedAt;
        budget.startedAt = startedAt;
        itemStartedAt = startedAt;
        itemDeadline = budget.deadline;
      }
      return 'retry';
    }
    if ('fail' in result) {
      const pressReason = asPressRetryReason(result.subreason);
      if (pressReason && typeof result.fail === 'string')
        return withCause(finishPress(item, attempt, result.fail, pressReason), result.cause);
    }
    const shown = loginReplayed ? (await capture()).screen : (afterDecline ?? fresh.screen);
    const shot = await shoot(item);
    if ('fail' in result) {
      // No login block ran, so the read before recovery still shows why the step missed.
      const keyboardMiss = loginMissing ? keyboardMissOf(item) : undefined;
      const outcome = withSuggestion(
        withSubreason(
          failed(
            item,
            attempt,
            keyboardMiss ? [`${reason}; `, ...segments(result.fail)] : result.fail,
            shown,
            shot,
            undefined,
            false,
            undefined,
            undefined,
            false,
            false,
            { keyboardMiss },
          ),
          result.subreason,
        ),
        result.suggestion,
      );
      return result.repeatedOptIn ? askedAgain(outcome, result.repeatedOptIn) : outcome;
    }
    return {
      ...withCause(
        withSubreason(
          failed(item, attempt, result.refuse.message, fresh.screen, shot),
          result.subreason,
        ),
        result.cause,
      ),
      refusal: refuseItem(item, result.refuse),
    };
  };

  // A wait ran out: whether its last read shows the login screen and the step may still start the saved login.
  const loginAfterWait = (item: Item): boolean => {
    if (!loginShows(waitEnd)) return false;
    loginSeen.add(item);
    return !loginsBegun.has(item) && !deps.cancelled?.();
  };
  // Offers that login through recovery, which reads the screen again before it acts: a login screen that left since
  // the wait's last read starts nothing. The wait already proved the target absent, so a recovery read that cannot
  // finish leaves the step's own failure standing. loginOnly: the step gets no turn between a dismissal and the login.
  const lateLogin = async (
    item: Item,
    attempt: number,
    reason: string,
    proof: InterruptionProof,
    loginOnly = false,
  ): ReturnType<typeof recovery> => {
    if (!loginAfterWait(item)) return undefined;
    for (;;) {
      const recovering = await recovery(item, attempt, reason, undefined, proof, () => {});
      if (recovering !== 'retry' || !loginOnly || loginsBegun.has(item)) return recovering;
    }
  };

  const dismissDevError = async (
    item: Item,
    observation: Observation,
    ref: string,
    until?: number,
  ): Promise<ActResult> => {
    const state = { mutationStarted, dispatchedOn, stepDispatched, dispatchStarted };
    try {
      return await mutate(
        item,
        observation,
        'press',
        (context) => deps.press(ref, context),
        until,
        'recovery',
      );
    } catch (error) {
      if (isAbort(error)) throw error;
      return {
        ok: false,
        proven: false,
        executed: false,
        ...(error instanceof QaDispatchError ? { error: `${error.code}: ` } : {}),
        ...(error instanceof QaDispatchError && error.code === 'TARGET_MOVED_BEFORE_DISPATCH'
          ? { mutation: 'none' as const }
          : {}),
      };
    } finally {
      ({ mutationStarted, dispatchedOn, stepDispatched, dispatchStarted } = state);
    }
  };
  const postActionEligible = (item: Item | undefined, screen: Screen): boolean =>
    deps.platform === 'ios' &&
    screen.devError?.variant === 'redbox' &&
    screen.devError.dismissRef !== undefined &&
    item?.kind === 'press' &&
    pressAct?.ok === true &&
    pressAct.executed !== false &&
    pressAct.mutation !== 'none' &&
    !pressNeedsReadback &&
    opts.recover !== false &&
    !sequence.devOverlayAccepted &&
    !postActionTried;

  const postActionOverlay = async (
    item: Item,
    observation: Observation,
    until?: number,
  ): Promise<Observation> => {
    const refuse = (cause: DevErrorRefusal, reason: string = DEV_ERROR_REFUSALS[cause]): never => {
      throw new ResolutionError({ refuse: `DEV_REDBOX_${cause}`, reason });
    };
    if (!postActionEligible(item, observation.screen)) return refuse('ACTION_UNCERTAIN');
    postActionTried = true;
    postActionShot = await shoot(item);
    postActionDevError = { variant: 'redbox', dismissal: 1 };
    recoveries += 1;
    const acted = await dismissDevError(
      item,
      observation,
      observation.screen.devError!.dismissRef!,
      until,
    );
    if (!acted.ok || acted.executed === false) {
      const code = refusalCode(acted.error);
      try {
        deps.note?.(`dev-error-dismiss-failed=${code ?? 'unknown'}`);
      } catch {
        // Diagnostics cannot change recovery.
      }
      return refuse(
        'DISMISS_FAILED',
        `${DEV_ERROR_REFUSALS.DISMISS_FAILED}${code ? `; runner refused: ${code}` : ''}`,
      );
    }
    const completionUncertain =
      "a development error overlay appeared after the step's action was sent; it was dismissed once to check the next screen, which did not prove the step completed and the step was not replayed";
    let after: Observation;
    try {
      after = await captureOnce(
        item.kind === 'check' ? undefined : item,
        false,
        true,
        'resolve',
        until,
      );
    } catch (error) {
      if (
        error instanceof CaptureDeadline ||
        error instanceof NativeCaptureError ||
        error instanceof NativeSnapshotIncomplete ||
        error instanceof PrivateInputCaptureError ||
        (error instanceof ResolutionError && error.code === 'SCREEN_EVIDENCE_INCOMPLETE')
      )
        return refuse('ACTION_UNCERTAIN', completionUncertain);
      throw error;
    }
    if (after.screen.front === 'dev-redbox')
      return refuse(
        'REPEATED',
        'a development error overlay was still in front after one dismissal; nothing else was tapped',
      );
    const next = block.items[block.items.indexOf(item) + 1];
    const target =
      next && (next.kind === 'press' || next.kind === 'fill' || next.kind === 'wait')
        ? next.target.quoted
        : undefined;
    if (
      after.screen.front !== 'app' ||
      after.screen.devError ||
      target === undefined ||
      !pressBase ||
      pressBase.elements.some((element) => element.testID === target) ||
      !after.screen.elements.some(
        (element) => element.testID === target && !element.ref.startsWith('react:'),
      )
    )
      return refuse('ACTION_UNCERTAIN', completionUncertain);
    postActionDevError = {
      ...postActionDevError,
      afterAction: true,
      proof: 'next-test-id-appeared',
    };
    sequence.devOverlayAccepted = true;
    postActionObservation = after;
    cached = {
      item: next,
      observation: after,
      ...(next.kind === 'press' ? { needsLabelProvenance: true as const } : {}),
    };
    return after;
  };

  // Dismisses the overlay with its own control, never replaying a step whose action may have run.
  const devErrorRecovery = async (
    item: Item,
    attempt: number,
    fresh: Observation,
    until?: number,
  ): Promise<'retry' | 'accepted' | WalkOutcome> => {
    let observation = fresh;
    const budget = stepBudgets.get(operationFor(item.line))!;
    const previousDismissal = budget.devErrorDismissals;
    let devError: LedgerRow['devError'] =
      fresh.screen.devError && previousDismissal
        ? { variant: fresh.screen.devError.variant, dismissal: previousDismissal }
        : undefined;
    const refuse = (
      cause: DevErrorRefusal,
      runnerCode?: string,
      reason: string = DEV_ERROR_REFUSALS[cause],
    ): WalkOutcome => {
      const message = `${reason}${runnerCode ? `; runner refused: ${runnerCode}` : ''}`;
      return {
        ...failed(
          item,
          attempt,
          message,
          observation.screen,
          undefined,
          undefined,
          false,
          false,
          devError,
        ),
        refusal: refuseItem(item, { code: `DEV_REDBOX_${cause}`, message }),
      };
    };
    const reobserve = async (): Promise<boolean> => {
      try {
        observation =
          until === undefined
            ? await capture(undefined, true, true)
            : await captureOnce(undefined, true, true, 'resolve', until);
        return true;
      } catch (error) {
        if (
          error instanceof CaptureDeadline ||
          (error instanceof ResolutionError && error.code === 'SCREEN_EVIDENCE_INCOMPLETE')
        )
          return false;
        throw error;
      }
    };
    if (sequence.devOverlayAccepted)
      return refuse('ACTION_UNCERTAIN', undefined, DEV_ERROR_RECURRENCE);
    if (mutationStarted) {
      if (!postActionEligible(item, fresh.screen)) return refuse('ACTION_UNCERTAIN');
      await postActionOverlay(item, fresh, until);
      emit({
        ...base(item, attempt),
        ...stored(pressSelector),
        outcome: 'pass',
        ...(postActionShot ? { screenshot: postActionShot } : {}),
      });
      return 'accepted';
    }
    while (observation.screen.front === 'dev-redbox') {
      const dismissal = budget.devErrorDismissals + 1;
      if (dismissal > DEV_ERROR_DISMISSALS) return refuse('REPEATED');
      const overlay = observation.screen.devError;
      const ref = overlay?.dismissRef;
      if (!overlay || !ref) return refuse('NO_SAFE_DISMISS');
      devError = { variant: overlay.variant, dismissal };
      budget.devErrorDismissals = dismissal;
      recoveries += 1;
      const acted = await dismissDevError(item, observation, ref, until);
      if (!acted.ok || acted.executed === false) {
        const code = refusalCode(acted.error);
        const moved =
          code === 'TARGET_MOVED_BEFORE_DISPATCH' ? movedGeometry(acted.error) : undefined;
        try {
          deps.note?.(
            `dev-error-dismiss-failed=${code ?? 'unknown'}${moved ? ` moved=${JSON.stringify(moved)}` : ''}`,
          );
        } catch {
          /* Diagnostics cannot change recovery. */
        }
        // LogBox's label-only Dismiss is refused at once until its moved-target path is fixed.
        if (
          acted.mutation !== 'none' ||
          dismissal >= DEV_ERROR_DISMISSALS ||
          (overlay.variant === 'logbox' && code === 'TARGET_MOVED_BEFORE_DISPATCH')
        )
          return refuse('DISMISS_FAILED', code);
        emit({
          ...base(item, attempt),
          outcome: 'retry',
          retryCause: 'DEV_REDBOX',
          devError,
          reason: `a development error overlay was in front; its Dismiss control was refused before any gesture${code ? ` (${code})` : ''} (${dismissal} of ${DEV_ERROR_DISMISSALS}); observing it again`,
        });
        if (!(await reobserve())) return refuse('CLEARANCE_UNPROVEN');
        continue;
      }
      emit({
        ...base(item, attempt),
        outcome: 'retry',
        retryCause: 'DEV_REDBOX',
        devError,
        reason: `a development error overlay was in front; dismissed it with its own Dismiss control (${dismissal} of ${DEV_ERROR_DISMISSALS}); retrying the step`,
      });
      if (!(await reobserve())) return refuse('CLEARANCE_UNPROVEN');
    }
    return 'retry';
  };

  const observeLatePress = async (
    item: Item & { kind: 'press' },
    attempt: number,
    before: Observation,
    original: Element | undefined,
    maxAttempts: number,
    first?: Observation,
    keyboardOnly = false,
    closedFirst = false,
  ): Promise<'pass' | { lateInterruption: Observation } | WalkOutcome> => {
    const opened = deps.now();
    const until = Math.min(
      opened + PRESS_RETRY_WINDOW_MS,
      itemDeadline ?? Infinity,
      deps.walkDeadlineMs ?? Infinity,
    );
    // The one confirming read after the window ends by the settle budget, the item and the walk.
    const confirmUntil = Math.min(
      opened + PRESS_RETRY_CONFIRM_LIMIT_MS,
      itemDeadline ?? Infinity,
      deps.walkDeadlineMs ?? Infinity,
    );
    const disposition = pressDisposition(pressAct!);
    const mayPass = disposition !== 'none' && !(!pressAct!.ok && pressAct!.mutation === 'none');
    const next = block.items[block.items.indexOf(item) + 1] ?? opts.nextBlockItem?.();
    const evidence = new PressRetryEvidence(
      before.screen,
      first?.screen,
      next,
      original,
      disposition,
      keyboardOnly,
    );
    let readsStarted = 0;
    let readsAdmitted = 0;
    let readOverran = false;
    let confirming = false;
    let confirmingRead = false;
    let readEndedAt = opened;
    let windowEnded = false;
    const report = (outcome: PressRetryDiagnostic['outcome']): void => {
      assertActive();
      try {
        deps.pressRetry?.({
          kind: 'press-retry',
          line: item.line,
          operationId: operationFor(item.line),
          outcome,
          readsStarted,
          readsAdmitted,
          proofReads: evidence.proofReads,
          screenChanged: evidence.screenChanged,
          targetChanged: evidence.targetChanged,
          initialUnchanged: evidence.initialUnchanged,
          initialDialog: evidence.initialDialog,
          readOverran,
          confirmingRead,
          firstDisposition: disposition,
          networkIdle: 'unknown',
        });
      } catch (error) {
        if (isAbort(error)) throw error;
        // Diagnostics cannot change the decision.
      }
    };
    const captureRefused = (code: string, message: string): WalkOutcome => {
      report('capture-refused');
      return {
        ...finishPress(item, attempt, message),
        refusal: refuseItem(item, { code, message }),
      };
    };
    const startRead = (): void => {
      readsStarted++;
      if (confirming) confirmingRead = true;
    };
    while (!confirming) {
      if (readsStarted >= PRESS_RETRY_READS || deps.now() >= until || windowEnded) {
        // The window's last read cast the first vote: one more read, at the same cadence, may confirm it.
        if (evidence.proofReads !== 1) break;
        const now = deps.now();
        const startAt = Math.max(now, readEndedAt + PRESS_RETRY_POLL_MS);
        if (startAt >= confirmUntil) break;
        if (startAt > now) await pause(startAt - now);
        if (deps.now() >= confirmUntil) break;
        confirming = true;
      }
      const readUntil = confirming ? confirmUntil : until;
      const previousReads = readsStarted;
      try {
        const observation = await captureOnce(
          item,
          false,
          true,
          before.platformPresence ? 'provenance' : 'resolve',
          readUntil,
          startRead,
        );
        usable(observation, item, readUntil);
        const observedPid = observation.screen.appProcessIdentifier;
        const beforePid = before.screen.appProcessIdentifier;
        if (beforePid && observedPid && beforePid !== observedPid) {
          appProcessLost('app-process-changed');
          throw processChanged();
        }
        readsAdmitted++;
        if (observation.screen.front === 'dev-redbox') {
          evidence.resetRead();
          if (
            readsAdmitted === 1 &&
            maxAttempts === 1 &&
            pressMayHaveActed &&
            mutationStarted &&
            postActionEligible(item, observation.screen)
          ) {
            const result = await devErrorRecovery(item, attempt, observation, until);
            // The dedicated overlay recovery owns this pass and its devError evidence.
            if (result === 'accepted') return 'pass';
          }
          return captureRefused(
            'DEV_REDBOX_ACTION_UNCERTAIN',
            sequence.devOverlayAccepted
              ? DEV_ERROR_RECURRENCE
              : DEV_ERROR_REFUSALS.ACTION_UNCERTAIN,
          );
        }
        evidence.admit(observation.screen);
        watching?.offer(observation.screen);
        // A dialog first seen after the window is not handed to the next item.
        if (evidence.interrupted && mayPass && !confirming) {
          report('dialog-interrupted');
          return { lateInterruption: observation };
        }
        if (evidence.proofReads === 2) {
          if (deps.now() >= readUntil) {
            evidence.resetRead();
            break;
          }
          report('passed-late');
          emit({
            ...base(item, attempt),
            ...stored(pressSelector),
            outcome: 'pass',
            reason: LATE_PRESS_PASS,
          });
          return 'pass';
        }
      } catch (error) {
        if (isAbort(error)) throw error;
        assertActive();
        // A read that could not start leaves the proof pair to the confirming-read check.
        if (readsStarted === previousReads && error instanceof CaptureDeadline) continue;
        evidence.resetRead();
        if (error instanceof PrivateInputCaptureError) {
          sequence.captureUnknown = true;
          const refusal = new PrivateInputCaptureError();
          return captureRefused(refusal.code, refusal.message);
        }
        if (error instanceof RenderError) {
          report('render-error');
          return finishPress(item, attempt, error.message);
        }
        if (error instanceof ResolutionError) {
          if (error.code === 'APP_PROCESS_CHANGED' || error.code === 'APP_PROCESS_UNKNOWN') {
            report('process-ended');
            const ended = error.code === 'APP_PROCESS_CHANGED' ? processChanged() : error;
            const result = finishPress(item, attempt, ended.message);
            return ended.code === 'APP_PROCESS_UNKNOWN'
              ? { ...result, refusal: refuseItem(item, ended) }
              : result;
          }
          if (error.code.startsWith('DEV_REDBOX_'))
            return captureRefused(error.code, error.message.slice(error.code.length + 2));
          if (error.code !== 'SCREEN_EVIDENCE_INCOMPLETE') throw error;
        } else if (
          !(error instanceof CaptureDeadline) &&
          !(error instanceof EvidenceExpired) &&
          !(error instanceof NativeCaptureError) &&
          !(error instanceof NativeSnapshotIncomplete)
        )
          throw error;
        if (
          error instanceof CaptureDeadline ||
          (error instanceof EvidenceExpired && error.itemExpired) ||
          deps.now() >= readUntil
        ) {
          readOverran = true;
          sequence.captureUnknown = true;
          break;
        }
        sequence.captureUnknown = true;
      }
      readEndedAt = deps.now();
      const remaining = until - readEndedAt;
      if (!confirming && readsStarted < PRESS_RETRY_READS && remaining > 0) {
        await pause(Math.min(PRESS_RETRY_POLL_MS, remaining));
        // A pause aimed at the window's end ends the window, even when the timer wakes a moment early.
        windowEnded = remaining <= PRESS_RETRY_POLL_MS;
      }
    }
    const reason = evidence.failure();
    report(reason);
    const refusal = deps.platform === 'ios' ? iosTapRefusal(pressAct!.error) : undefined;
    const outcome = finishPress(
      item,
      attempt,
      pressRetryDetail(reason, disposition, closedFirst, refusal),
      reason,
    );
    return closedFirst ? withCause(outcome, 'keyboard_closed_first') : outcome;
  };

  // The step a phrase check is decided together with: the next one, when it too needs the model.
  const lookahead = (item: Item): Exclude<Item, { kind: 'check' }> | undefined => {
    const next = block.items[block.items.indexOf(item) + 1];
    return item.kind === 'check' &&
      !item.literal &&
      next &&
      next.kind !== 'check' &&
      stepTarget(next)?.quoted === undefined
      ? next
      : undefined;
  };
  const mockStart = (item: Item): MockStart => ({
    origin: opts.origin ?? 'plan',
    ...(opts.parent !== undefined
      ? { support: opts.login ? 'login' : 'interruption', parent: opts.parent }
      : {}),
    asks: [
      ...Object.values(
        item.kind === 'check' ? questionIds(item, lookahead(item)) : questionIds(undefined, item),
      ),
      ...(opts.recover !== false && deps.interruptionVeto && item.kind !== 'echo'
        ? ['interruption']
        : []),
    ],
  });

  const paceBefore = async (item: Item): Promise<void> => {
    if (!deps.paceMs || !planWalk || !PACED_STEPS.has(item.kind)) return;
    if (sequence.screenSince === undefined) return;
    const left = sequence.screenSince + deps.paceMs - deps.now();
    if (left <= 0) return;
    // The walker's own line is still the previous step's here.
    const observe =
      deps.timing && ((event: TimingEvent) => deps.timing?.({ ...event, line: item.line }));
    // A mocked app lost during the wait is left to the step's own first read: until the step's start is
    // announced, the loss would be told of the step before it, which already passed.
    await measureTiming(observe, deps.now, 'pace', async () => {
      assertNotCancelled();
      // Timers drop fractions of a millisecond, which would send the step early.
      await deps.sleep(Math.ceil(left));
      assertNotCancelled();
    });
    // A check may have decided this step before the wait, on a screen that can have changed since.
    cached = undefined;
  };

  items: for (const item of block.items) {
    stopWatching();
    if (!seenFor(item)) sequence.seenAfterTap = undefined;
    if (opts.fromLine !== undefined && item.line < opts.fromLine) {
      if (item.kind === 'echo') declareEcho(item.input);
      continue;
    }
    const unproven = drawNotProven();
    if (unproven) return unproven;
    // A declaration checks nothing on screen, so it never proves a draw; the next step does.
    const pendingDraw = item.kind === 'echo' ? undefined : sequence.unverifiedDraw;
    if (pendingDraw && pendingDraw.proving === undefined) pendingDraw.proving = item.line;
    else if (pendingDraw && pendingDraw.proving !== item.line) {
      // The proving item ended without a row of its own, so nothing proved the draw.
      pendingDraw.notProven = `line ${pendingDraw.proving} did not report a result, so nothing proved the unverified draw on line ${pendingDraw.line}`;
      const outcome = drawNotProven();
      if (outcome) return outcome;
    }
    // Before the request-fault check, so a stop during the wait still ends the walk before this step.
    await paceBefore(item);
    // Request faults that stopped (a lost count or late failure, rules that lapsed, or a matched request through a
    // fetch wrapper whose delegate is unknown or with options React Native's fetch would read again) stop the walk
    // before its next step.
    try {
      deps.requestFaults?.check?.();
    } catch (error) {
      if (!(error instanceof RequestFaultUnavailable)) throw error;
      const refusal = { code: error.code, message: error.message };
      return { ...failed(item, 1, refusal.message, latest, undefined), refusal };
    }
    itemObservationStart = sequence.observation;
    activeItem = item;
    processGuard = deps.appProcess;
    if (!opts.frontOperation) {
      frontOp =
        deps.platform === 'android' && deps.recoverFront
          ? new AndroidFrontOperation(Infinity, deps.now, deps.cancelled)
          : undefined;
      frontBase = undefined;
      frontCut = false;
    }
    pressVetoed = undefined;
    recoveryVeto = undefined;
    pressBase = undefined;
    pressAct = undefined;
    pressSelector = undefined;
    pressNeedsReadback = false;
    postActionTried = false;
    postActionShot = undefined;
    postActionObservation = undefined;
    postActionDevError = undefined;
    pressDispatch = undefined;
    pressMayHaveActed = false;
    promptPress = undefined;
    actionSent = false;
    pressReadbackStarted = false;
    mutationStarted = false;
    itemAuthorizations = sequence.authorizations ?? 0;
    itemStartAuthorizations = itemAuthorizations;
    // Nested login and recovery walks never recover themselves; only the plan's own walk does.
    if (opts.recover !== false)
      sequence.planItem = { line: item.line, sends: sequence.stepSends ?? 0 };
    stepDispatched = false;
    itemDispatched = false;
    fillMethod = undefined;
    fillMismatch = undefined;
    keyboardCleared = undefined;
    firstTouchTaken = false;
    fillHandlerAttempted = false;
    fillHandlerRefused = false;
    enrichment = undefined;
    waitAttempt = 'none';
    launchWait = undefined;
    consumed = undefined;
    implicitWaitMs = undefined;
    preparationResets = undefined;
    const operationId = operationFor(item.line);
    history?.reads.enter(operationId, item.line, opts.origin !== 'plan');
    let budget = stepBudgets.get(operationId);
    if (!budget || budget.devErrorDismissals === 0) {
      const startedAt = deps.now();
      budget = {
        startedAt,
        deadline:
          item.kind === 'wait'
            ? startedAt + waitAllowanceMs(item)
            : item.kind === 'scroll' && item.until
              ? startedAt + PHRASE_WAIT_BUDGET_MS
              : item.kind === 'link'
                ? startedAt + WAIT_BUDGET_MS
                : undefined,
        devErrorDismissals: 0,
      };
      stepBudgets.set(operationId, budget);
    }
    itemStartedAt = budget.startedAt;
    itemDeadline = budget.deadline;
    history?.deadline('item', itemDeadline, { startedAt: itemStartedAt });
    let pixelBaselineTaken = false;
    let fieldRunnerAsked = false;
    // This allowance survives recovery retries of the item.
    let itemKeyboardAttempted = false;
    // An Android quoted Fill's one fresh decision after its target was refused: unused, pending (holding the
    // refusal it answers) until the walker next decides the target, then spent.
    let redecide: 'unused' | ResolutionError | 'spent' = 'unused';
    // Set by either keyboard clearance of a covered press; no scroll may follow it on this step.
    let keyboardClearedOnStep = false;
    let androidClearance: Observation | 'spent' | undefined;
    lineRead = undefined;
    literalReportRead = undefined;
    hiddenTried = false;
    hiddenTap = undefined;
    let pixelBaseline:
      | {
          target: NonNullable<ReturnType<typeof pixelTarget>>;
          crop: PixelCrop;
          handles: ReturnType<typeof textHandleFrames>;
        }
      | undefined;
    // The pre-send baseline's own refusal: the planned press never left, so only a front check may follow.
    let pixelMoved: QaDispatchError | undefined;
    // This Tap's latest occlusion refusal: it sent nothing, and what stops the step after it never replaces it.
    let tapOcclusion: TapOcclusion | undefined;
    // Kept over recovery retries: its two looks and its waiting time are the step's, not an attempt's.
    const look = (coverLook = coverLookFor(item));
    let coverWaitMs = 0;
    attempts: for (;;) {
      interruptionWithheld = undefined;
      overlayRows.delete(item.line);
      scrollBands.delete(item.line);
      groundProofs.delete(item.line);
      targetRows.delete(item.line);
      waitEnd = undefined;
      line = item.line;
      deps.continuityLine?.(lossLine());
      // Support blocks walk without recovery and never spend it; a login replay re-arms it for this retry.
      if (!consumed && opts.recover !== false && (item.kind === 'press' || item.kind === 'fill')) {
        // One allowance per step: launch first; else, for a Tap, the one the last passed Tap or Open link armed. A
        // Fill leaves that one.
        if (sequence.launchWait)
          launchWait =
            typeof sequence.launchWait === 'object'
              ? sequence.launchWait
              : {
                  startedAt: deps.now(),
                  ...(sequence.launchWait === 'link' ? { sinceLink: sequence.tapWait?.line } : {}),
                };
        else if (item.kind === 'press' && sequence.tapWait)
          launchWait = {
            startedAt: sequence.tapWait.startedAt ?? deps.now(),
            afterTap: sequence.tapWait.line,
            ...(sequence.tapWait.link ? { afterLink: true } : {}),
          };
        sequence.launchWait = false;
        if (item.kind === 'press') sequence.tapWait = undefined;
      }
      deps.start?.({
        operationId: operationFor(item.line),
        line: item.line,
        kind: item.kind === 'check' ? 'check' : 'step',
        t: deps.now(),
        ...(isMockWalk() ? { mock: mockStart(item) } : {}),
      });
      if (item.kind === 'echo') {
        declareEcho(item.input);
        emit({ ...base(item, 1), resolvedBy: 'exact', outcome: 'declared' });
        continue items;
      }
      let ordinaryTapRefusal:
        | {
            error: ResolutionError;
            observation: number;
            exclusions?: CandidateExclusion[];
            // The admitted read the refusal was decided on.
            before: Observation;
          }
        | undefined;
      currentAttempt = 1;
      // A Scroll stopped at the app's own alert is final: a retry could pass it once the alert is
      // gone, so no recovery route takes it. A saved step's miss is re-walked instead.
      let endedAtAlert = false;
      let targetPending = false;
      let terminalWaitMiss = false;
      resolvedBy = item.source === 'jev' && !replay ? 'jev' : 'exact';
      if (item.kind === 'keyboard-enter') {
        assertActive();
        const refusal = keyboardEnterRefusal(deps.platform);
        return { ...failed(item, 1, refusal.message, latest, undefined), refusal };
      }
      if (item.kind === 'keyboard-hide') {
        const outcome = await hideKeyboard(item);
        if (outcome) return outcome;
        continue items;
      }
      if (item.kind === 'app-restart') {
        const outcome = await awaitRestart(item);
        if (outcome) return outcome;
        continue items;
      }
      if (item.kind === 'draw') {
        let outcome: WalkOutcome | undefined;
        try {
          outcome = await drawLine(item);
        } catch (error) {
          if (isAbort(error)) throw error;
          if (error instanceof RenderError)
            return failed(item, 1, error.message, latest, undefined, undefined, false, false);
          const code = (error as { code?: unknown }).code;
          if (typeof code !== 'string') throw error;
          const covering =
            error instanceof NativeCaptureError || error instanceof NativeSnapshotIncomplete
              ? await coveringFront()
              : undefined;
          // A read that failed mid-line ends it: strokes already sent are never sent again.
          const refusal = covering ?? {
            code,
            message:
              error instanceof ResolutionError
                ? error.message.slice(code.length + 2)
                : 'the screen could not be read while drawing; no stroke was sent again',
          };
          return {
            ...failed(item, 1, `${refusal.code}: ${refusal.message}`, latest, undefined),
            refusal: refuseItem(item, refusal),
          };
        }
        if (outcome) return outcome;
        continue items;
      }
      if (item.kind === 'request-fault') {
        assertActive();
        try {
          if (!deps.requestFaults)
            throw new RequestFaultUnavailable(
              'request fault steps need the debugger connection of a development build',
            );
          await deps.requestFaults.arm(`${block.slug}:${item.line}`, item.line, item.fault);
        } catch (error) {
          if (!(error instanceof RequestFaultUnavailable)) throw error;
          const refusal = { code: error.code, message: error.message };
          return { ...failed(item, 1, refusal.message, latest, undefined), refusal };
        }
        const { matched: _matched, ...rule } = ruleSummary(item.line, item.fault, 0);
        emit({ ...base(item, 1), outcome: 'pass', requestFault: rule });
        continue items;
      }
      if (item.kind === 'field') {
        const fieldFailed = (reason: string, suggestion?: string, kind?: 'step'): WalkOutcome => {
          emit({ ...base(item, 1), outcome: 'fail', reason });
          return {
            block: { key: block.slug, outcome: 'fail', source: 'discovered' },
            rows,
            ...(privateFills.length ? { privateFills } : {}),
            ...(recoveries ? { recoveries } : {}),
            failure: {
              step: item.line,
              seen: reason,
              ...(suggestion ? { suggestion } : {}),
              ...(kind ? { kind } : {}),
            },
          };
        };
        const until = itemStartedAt + WAIT_BUDGET_MS;
        let reads = 0;
        let started = 0;
        let last:
          | FieldView
          | NativeSnapshotIncomplete
          | NativeCaptureError
          | ResolutionError
          | undefined;
        while (started < WAIT_BUDGET_MS / WAIT_POLL_MS && deps.now() < until) {
          const readFrom = deps.now();
          started++;
          try {
            const view = await readField(item.target.quoted!, until);
            reads++;
            last = view;
            const verdict = fieldPresence(view);
            if (verdict.verdict === 'present') {
              if (started > 1) implicitWaitMs = deps.now() - itemStartedAt;
              emit({
                ...base(item, 1),
                outcome: 'pass',
                ...(verdict.via === 'wrapper' ? { reason: WRAPPER_PRESENT_REASON } : {}),
              });
              continue items;
            }
          } catch (error) {
            if (isAbort(error)) throw error;
            if (error instanceof QaDispatchError && error.code === 'RUN_CANCELLED') throw error;
            const deadline = error instanceof CaptureDeadline;
            if (
              (error instanceof NativeCaptureError || (deadline && last === undefined)) &&
              !fieldRunnerAsked &&
              deps.recoverRunner &&
              opts.recover !== false &&
              !deps.cancelled?.()
            ) {
              fieldRunnerAsked = true;
              const runner = await deps.recoverRunner();
              if (runner === 'relaunched') {
                // The failed or cut read and the runner's restart belong to QaReN, not the plan
                // allowance, so the restarted runner gets the whole allowance the read found left.
                budget.startedAt += deps.now() - readFrom;
                itemStartedAt = budget.startedAt;
                emit({ ...base(item, 1), outcome: 'retry', reason: RUNNER_RELAUNCHED });
                continue attempts;
              }
              if (runner === 'down') return refuseRunnerDown(item);
              if (runner === 'app-changed') {
                appProcessLost('app-process-changed');
                return fieldFailed(processChanged().message);
              }
            }
            if (deadline) break;
            if (error instanceof NativeSnapshotIncomplete || error instanceof NativeCaptureError) {
              if (error instanceof NativeSnapshotIncomplete) sequence.captureUnknown = true;
              last = error;
            } else if (error instanceof PrivateInputCaptureError) {
              sequence.captureUnknown = true;
              return captureRefusal(item, 1, error);
            } else if (error instanceof RenderError) {
              return fieldFailed(error.message);
            } else if (error instanceof ResolutionError) {
              if (error.code.startsWith('DEV_REDBOX_')) {
                const message = error.message.slice(error.code.length + 2);
                return {
                  ...fieldFailed(message),
                  refusal: refuseItem(item, { code: error.code, message }),
                };
              }
              if (error.code === 'APP_PROCESS_CHANGED')
                return fieldFailed(processChanged().message);
              if (error.code === 'APP_PROCESS_UNKNOWN') {
                const ended = error;
                return {
                  ...fieldFailed(ended.message),
                  refusal: refuseItem(item, { code: ended.code, message: ended.message }),
                };
              }
              if (error.code !== 'SCREEN_EVIDENCE_INCOMPLETE') throw error;
              last = error;
            } else {
              throw error;
            }
          }
          const remaining = until - deps.now();
          if (remaining <= 0) break;
          await pause(Math.min(WAIT_POLL_MS, remaining));
        }
        const elapsed = deps.now() - itemStartedAt;
        if (
          last === undefined ||
          last instanceof NativeSnapshotIncomplete ||
          last instanceof NativeCaptureError
        ) {
          const covering = await coveringFront();
          if (covering)
            return { ...fieldFailed(covering.message), refusal: refuseItem(item, covering) };
        }
        if (last instanceof NativeSnapshotIncomplete)
          return captureRefusal(item, 1, last.withReads(started, elapsed));
        if (last instanceof NativeCaptureError) return captureRefusal(item, 1, last);
        const timing = `reads=${reads}; elapsed_ms=${elapsed}; budget_ms=${WAIT_BUDGET_MS}`;
        const view = last instanceof ResolutionError ? undefined : last;
        const verdict = view && fieldPresence(view);
        if (verdict?.verdict === 'absent')
          return fieldFailed(
            `FIELD_ABSENT: no control has this testID; ${timing}`,
            "quote the control's testID exactly, or add a step before this line that opens the screen that shows it",
            'step',
          );
        const gap = verdict?.verdict === 'unsure' ? verdict.gap : 'capture';
        const kind = verdict?.verdict === 'unsure' ? verdict.kind : undefined;
        const front = gap === 'front' ? view?.front : undefined;
        const suggestion = front
          ? clearFront(front)
          : gap === 'offscreen' || gap === 'under-keyboard' || gap === 'covered'
            ? 'add a step before this line that brings the control into view'
            : kind
              ? 'quote the testID of the control itself; QaReN found no proof that this testID names a control'
              : gap === 'ambiguous'
                ? 'give the control a testID no other element on the screen has'
                : undefined;
        return fieldFailed(
          `FIELD_PRESENCE_UNSURE: ${gap}${front ? `; front=${front}` : ''}${kind ? `; kind=${kind}` : ''}; ${timing}`,
          suggestion,
        );
      }
      if (item.kind === 'fill' && !typed.includes(fillText(item))) typed.push(fillText(item));
      try {
        // A saved step's wait that already began, resumed: the plan line gets no look of its own.
        if (launchWait?.stored?.begun) throw launchWait.stored.begun;
        if (item.kind === 'link') {
          const outcome = await linkLine(item, currentAttempt);
          if (outcome) return outcome;
          continue items;
        }
        if (item.kind === 'check' && item.absent) {
          const outcome = await absenceCheck(item);
          if (outcome) return outcome;
          continue items;
        }
        if (item.kind === 'check') {
          // This attempt's start: the step's, or the moment recovery started it again.
          const checkStartedAt = deps.now();
          const nextStep = lookahead(item);
          let before = await capture(nextStep, !item.literal);
          if (look) before = await lookAgain(look, checkStartedAt + WAIT_BUDGET_MS, before);
          resolvedBy = item.literal ? 'exact' : 'jev';
          let decision: ScreenDecision;
          let freshness = 1;
          let reasks = CHECK.reasks;
          for (;;) {
            try {
              decision = await decide(before, item, nextStep);
            } catch (error) {
              if (isAbort(error)) throw error;
              if (!(error instanceof EvidenceExpired) || freshness-- <= 0) throw error;
              metric('refresh', before);
              before = await capture(nextStep, !item.literal);
              continue;
            }
            if (decision.check !== 'unsure' || reasks-- <= 0) break;
            metric('reask', before);
            await pause(WAIT_POLL_MS);
            before = await capture(nextStep, !item.literal);
          }
          const shot = await shoot(item);
          if (decision.check === 'pass') {
            if (nextStep) cached = { item: nextStep, observation: before, decision };
            const cut = await settlePassedCheck(item, before.screen, shot);
            if (cut) return cut;
            continue items;
          }
          const nearMiss =
            item.literal && decision.check === 'fail'
              ? literalEvidence(before.screen, item.text, 'contains').nearMiss
              : undefined;
          let reason =
            decision.check === 'unsure'
              ? 'CHECK_UNSURE: the expectation remained uncertain after a fresh-screen re-ask'
              : `"${item.text}" is not satisfied on screen${nearMiss ? NEAR_MISS[nearMiss] : ''}`;
          // A failed literal check decides on a read taken after recovery's, so a recovery read that
          // could not finish does not end it. Any other check has no later read to decide on.
          const rereads =
            item.literal && decision.check === 'fail' && before.screen.front === 'app';
          const recoveryRead: { unread?: NativeSnapshotIncomplete | ResolutionError } = {};
          if (decision.check === 'unsure' || decision.check === 'fail') {
            const recovering = await recovery(
              item,
              1,
              reason,
              undefined,
              'absent-surface',
              rereads
                ? (error) => {
                    recoveryRead.unread = error;
                  }
                : undefined,
            );
            if (recovering === 'accepted') continue items;
            if (recovering === 'retry') continue attempts;
            if (recovering) return recovering;
          }
          let hidden: HiddenText | undefined;
          try {
            const read = (lineRead as Observation | undefined)?.screen;
            // A literal check matches screen text by containing it, never an identifier.
            hidden =
              deps.platform === 'ios' && item.literal && decision.check === 'fail' && read
                ? hiddenFromAccessibility(
                    { quoted: item.text, phrase: item.text, exact: 'text' },
                    read,
                    'contains',
                  )
                : undefined;
          } catch {
            // A diagnosis that fails leaves the check to its wait below.
          }
          // Recovery found nothing to act on: a failed literal check read on the app reads the screen
          // again, sending nothing, until its text appears or 15 s from this attempt's start. Recovery's
          // slow read can use that up on a large screen and its content may be out of date by its end, so
          // one ordinary read after it always gets its own time. Text recovery's read showed only as hidden
          // from accessibility gets that one read too, as it may be shown by then or elsewhere, and no more.
          let failShot = shot;
          // The failure's text and screenshot describe the newest read the wait admitted.
          let failScreen = before.screen;
          let failedOn: Observation | undefined;
          // The wait's last admitted read could not decide the check either.
          let undecided = false;
          let unsureNext: string = item.literal
            ? UNSURE_CHECK_NEXT.literal
            : UNSURE_CHECK_NEXT.phrase;
          if (rereads && opts.recover !== false && deps.hideDevMenu) {
            const deadline = checkStartedAt + WAIT_BUDGET_MS;
            // When the wait's first completed read must end; later reads keep to the allowance.
            let freshUntil = deadline;
            const settleStartedAt = deps.now();
            let ended: Exclude<Screen['front'], 'app'> | undefined;
            let reads = 0;
            let admitted = 0;
            // After the wait's first completed read, a read starts only with as long left as the latest one took.
            let readMs = before.timing.completedAt - before.timing.startedAt;
            // A read its deadline cut short; the wait then ends.
            let cut = false;
            // The wait's last admitted read, and whether its decision was unsure.
            let lastRead: Observation | undefined;
            let unsure = false;
            // The last read the wait took decides how it ends, as a Wait's last read does.
            let incomplete: NativeSnapshotIncomplete | undefined;
            try {
              await pause(WAIT_POLL_MS);
              freshUntil = Math.max(
                deadline,
                deps.now() + Math.max(FRESH_READ_MIN_MS, 2 * Math.max(0, readMs)),
              );
              // The poll count bounds the wait too, so a clock that does not advance cannot hold it open.
              for (let polls = 0; polls <= WAIT_BUDGET_MS / WAIT_POLL_MS; polls += 1) {
                const until = admitted === 0 ? freshUntil : deadline;
                if (polls > 0) {
                  const pauseMs = Math.min(WAIT_POLL_MS, until - deps.now());
                  if (until - deps.now() - pauseMs <= Math.max(0, readMs)) break;
                  await pause(pauseMs);
                  if (until - deps.now() <= Math.max(0, readMs)) break;
                }
                reads += 1;
                let read: Observation;
                try {
                  read = look
                    ? await lookAgain(look, until)
                    : await captureOnce(undefined, false, false, 'resolve', until);
                } catch (error) {
                  if (!(error instanceof NativeSnapshotIncomplete)) throw error;
                  sequence.captureUnknown = true;
                  incomplete = error;
                  continue;
                }
                admitted += 1;
                incomplete = undefined;
                readMs = read.timing.completedAt - read.timing.startedAt;
                const late = await decide(read, item);
                lastRead = read;
                unsure = late.check === 'unsure';
                if (late.check === 'pass') {
                  implicitWaitMs = deps.now() - settleStartedAt;
                  const lateShot = await shoot(item);
                  const lateCut = await settlePassedCheck(item, read.screen, lateShot);
                  if (lateCut) return lateCut;
                  continue items;
                }
                if (read.screen.front !== 'app') {
                  ended = read.screen.front;
                  break;
                }
                if (hidden) break;
              }
            } catch (error) {
              if (!(error instanceof CaptureDeadline)) throw error;
              cut = true;
            } finally {
              implicitWaitMs = deps.now() - settleStartedAt;
            }
            if (incomplete) throw incomplete.withReads(reads, Math.round(implicitWaitMs));
            // Neither recovery's read nor one after it finished, so only a read from before recovery is left,
            // and that is too old to fail the app on.
            if (admitted === 0 && recoveryRead.unread) throw recoveryRead.unread;
            if (lastRead) failScreen = lastRead.screen;
            failedOn = lastRead;
            // No read follows a cut one here, so the read the failure shows is also the one that explains it.
            if (cut) literalReportRead = lastRead?.screen;
            // As above when recovery's slow read finished and used up the allowance: only the old read is left.
            const unreadSince = admitted === 0 && freshUntil > deadline;
            undecided = (unsure && !ended) || unreadSince;
            const allowance = `${WAIT_BUDGET_MS / 1000} s allowance`;
            if (unreadSince) {
              reason =
                "CHECK_UNSURE: the check's read of the screen after recovery did not finish in the time left for it";
              unsureNext = UNSURE_CHECK_NEXT.read;
            } else if (undecided)
              reason =
                'CHECK_UNSURE: the expectation remained uncertain after a fresh-screen re-ask';
            else if (ended)
              reason += `; the check stopped looking for it when ${SETTLE_ENDED_BY[ended]} came in front`;
            else if (admitted === 0)
              reason += `; the check's next read of the screen did not finish within its ${allowance}`;
            else if (!hidden) {
              reason += `; the check did not find it within its ${allowance}`;
              if (lastRead && lastRead.timing.completedAt > deadline)
                reason += ' or in one more read after recovery';
            }
            waitEnd = lastRead?.screen;
            const late = await lateLogin(item, 1, reason, 'absent-surface');
            if (late === 'accepted') continue items;
            if (late === 'retry') continue attempts;
            if (late) return late;
            // The failure's screenshot shows the newest read, as its screen does, when that read was the last.
            if (admitted > 0 && !cut) failShot = await shoot(item);
          }
          if (look && decision.check === 'fail' && !undecided) {
            const stands = failedOn ?? before;
            const again = await look.confirm(stands);
            if (again) {
              speakFor(again);
              const late = await decide(again, item);
              if (late.check === 'pass') {
                const lateShot = await shoot(item);
                const lateCut = await settlePassedCheck(item, again.screen, lateShot);
                if (lateCut) return lateCut;
                continue items;
              }
            }
            failScreen = (again ?? stands).screen;
            const cover = look.rule.hidden(failScreen);
            if (cover) reason += `; the text is under a view that hides it (${coverWords(cover)})`;
          }
          const definite = decision.check === 'fail' && !undecided;
          if (definite && item.literal) reason += loginNeverBegan(item, failScreen);
          const checkFailure = failed(
            item,
            1,
            hidden && !undecided ? reason + hiddenTextClause(hidden, item.text, privacy) : reason,
            failScreen,
            failShot,
            undefined,
            false,
            undefined,
            undefined,
            false,
            false,
            { keyboardMiss: definite ? keyboardMissOf(item) : undefined },
          );
          if (!definite) return withSuggestion(checkFailure, unsureNext);
          const outcome = judged(checkFailure, before.screen);
          return item.literal ? nameMaskedLabels(outcome, item) : outcome;
        }

        if (item.kind === 'wait') {
          resolvedBy = item.target.quoted === undefined ? 'jev' : resolvedBy;
          const budget = waitAllowanceMs(item);
          const waitStarted = itemStartedAt;
          const deadline = itemDeadline!;
          const held = cached?.item === item ? cached : undefined;
          // Only the step's first look can find a target the person did not bring up: a later attempt of the
          // same step reads after the cue was shown.
          const stepBudget = stepBudgets.get(operationFor(item.line))!;
          const firstLook = item.person !== undefined && !stepBudget.looked;
          stepBudget.looked = true;
          // Only a walk that can ask its runner measures the read it may refund.
          const readFrom = deps.recoverRunner ? deps.now() : 0;
          let observation: Observation;
          try {
            observation =
              held?.observation ?? (await captureOnce(item, false, false, 'resolve', deadline));
          } catch (error) {
            if (!(error instanceof CaptureDeadline)) throw error;
            const timedOut = (): WalkOutcome =>
              failed(
                item,
                1,
                `TARGET_WAIT_TIMEOUT: target was not observed within ${budget}ms; no capture completed before the wait deadline; cause=capture-deadline; elapsed_ms=${Math.round(deps.now() - waitStarted)}; next_action=inspect_capture_health${lineLimitNote(item, 'a screen read finished')}`,
                { elements: [], visibleText: [], front: 'app' },
                undefined,
              );
            // Nothing is emitted yet: QaReN's runner is asked first, and this result stands if it answers.
            if (deps.recoverRunner && opts.recover !== false && !deps.cancelled?.())
              throw new RunnerQuestion(timedOut, Math.max(0, deps.now() - readFrom));
            return timedOut();
          }
          cached = undefined;
          const heldRead = observation;
          // A held read was not made for this Wait, so nothing has noted it yet.
          seePartial(item, observation.screen);
          if (look) observation = await lookAgain(look, deadline, observation);
          const heldDecision = observation === heldRead ? held?.decision : undefined;
          const probe = visibilityProbe(item, deadline);
          // A read that finished in time is decided after the deadline when a later look for a cover used that up.
          const lateProbe = look && visibilityProbe(item);
          let replayMiss: ResolutionError | undefined;
          let unsure = false;
          // The observation that passed counted a text input hidden in place (hiddenInputPresence).
          let hiddenPresent = false;
          // The native wrapper the passing observation counted for a React-only field (wrapperPresence).
          let wrapperPresent: Element | undefined;
          // The passing observation no longer shows the words; this reading after the Tap did.
          let counted: WalkSequence['seenAfterTap'];
          let absent = 0;
          let observations = 0;
          let reactOnlyObservations = 0;
          const absentScreens = new Set<string>();
          const visible = async (s: Observation, initial?: ScreenDecision): Promise<boolean> => {
            let observed;
            try {
              observed = await (lateProbe && deps.now() >= deadline ? lateProbe : probe)(
                s,
                initial,
              );
            } catch (error) {
              if (
                error instanceof ResolutionError &&
                error.code === 'REPLAY_SELECTOR' &&
                (counted = sightingOn(item, s.screen))
              ) {
                observation = s;
                return true;
              }
              if (
                !(error instanceof ResolutionError) ||
                error.code !== 'REPLAY_SELECTOR' ||
                item.target.exact !== 'id' ||
                deps.now() >= deadline
              )
                throw error;
              replayMiss = error;
              observation = s;
              return false;
            }
            observation = observed.observation;
            unsure = observed.unsure === true;
            hiddenPresent = observed.hidden === true;
            wrapperPresent = observed.wrapper;
            if (!observed.found && (counted = sightingOn(item, observation.screen))) return true;
            targetPending = !observed.found && item.target.quoted !== undefined;
            observations += 1;
            if (!observed.found && reactOnlyTarget(item.target, observation.screen))
              reactOnlyObservations += 1;
            // A presence capture can join the same screen differently: only cheap ones build the history.
            if (
              !observed.found &&
              !unsure &&
              item.target.quoted !== undefined &&
              !observation.platformPresence
            ) {
              absent += 1;
              absentScreens.add(screenSignature(observation.screen));
            }
            return observed.found;
          };
          // The one presence capture that reads React's layout, once a lone React-only identity holds still.
          let facts: Observation | undefined;
          let expired = false;
          let fresh = false;
          let scrolled:
            | { before: Screen; signature: string; container: Element; act: ActResult }
            | undefined;
          let found = false;
          try {
            found = await visible(observation, heldDecision);
          } catch (error) {
            // The first check's evidence refresh is bounded like every poll; judge what was observed.
            if (!(error instanceof CaptureDeadline)) throw error;
            expired = true;
          }
          const alreadyThere = firstLook && found;
          while (!found && deps.now() < deadline) {
            const lone = fresh ? reactOnlyTarget(item.target, observation.screen) : undefined;
            fresh = false;
            const proven =
              lone &&
              item.target.exact !== 'id' &&
              !item.precondition &&
              observation.screen.front === 'app' &&
              (observation.screen.captureCoverage?.native ??
                observation.screen.coverage?.native) === 'complete' &&
              absent >= 2 &&
              absentScreens.size === 1;
            const view = proven ? reactOnlyViewport(lone) : undefined;
            if (view?.where === 'inside' && reactOnlyFactsOf(lone!)?.accessibleAncestor) {
              const reason = reactOnlyMiss(item.target, observation.screen, absent, waitAttempt)!;
              // A React-only target may sit behind an interruption; recovery gets its own bounded capture.
              const recovering = await recovery(
                item,
                1,
                reason,
                deps.now() + CAPTURE_BUDGET_MS,
                'covered-target',
              );
              if (recovering === 'accepted') continue items;
              if (recovering === 'retry') continue attempts;
              if (recovering) return recovering;
              return judged(
                failed(
                  item,
                  1,
                  reason,
                  observation.screen,
                  await shoot(item),
                  undefined,
                  false,
                  'TARGET_NOT_FOUND',
                ),
                observation.screen,
              );
            }
            if (
              waitAttempt === 'none' &&
              view?.container &&
              (view.where === 'below' || view.where === 'above') &&
              // The swipe band must lie in the field's own scroll container.
              scrollUntilContainer(item.target, observation.screen) === view.container
            ) {
              const before = observation.screen;
              let act: ActResult | undefined;
              try {
                act = await mutate(
                  item,
                  observation,
                  'scroll',
                  (context) =>
                    deps.scroll(
                      view.where === 'below' ? 'down' : 'up',
                      context,
                      undefined,
                      bandFor(item, item.target, before),
                    ),
                  deadline,
                );
              } catch (error) {
                // Stale evidence dispatched nothing; the next poll re-evaluates on a fresh capture.
                if (isAbort(error) || !(error instanceof EvidenceExpired)) throw error;
                if (error.itemExpired) break;
              }
              if (act) {
                waitAttempt = 'scroll';
                sequence.momentum = true;
                // Movement is judged cheap capture against cheap capture, never against the layout read.
                scrolled = {
                  before,
                  signature: [...absentScreens][0],
                  container: view.container,
                  act,
                };
                // The screen this scroll moves is expected to change; count observations afresh.
                absent = 0;
                absentScreens.clear();
              }
            }
            const enrich =
              !enrichment &&
              !observation.platformPresence &&
              !!reactOnlyTarget(item.target, observation.screen) &&
              absent >= 2 &&
              absentScreens.size === 1;
            await pause(Math.min(WAIT_POLL_MS, deadline - deps.now()));
            if (deps.now() >= deadline) break;
            if (enrich)
              enrichment = {
                at: deps.now(),
                budget: Math.max(
                  1,
                  Math.min(NATIVE_PRESENCE_BUDGET_MS, Math.floor(deadline - deps.now())),
                ),
              };
            try {
              const read =
                look && !enrich
                  ? undefined
                  : await captureOnce(
                      item,
                      false,
                      false,
                      enrich ? 'provenance' : 'resolve',
                      deadline,
                    );
              const next = look ? await lookAgain(look, deadline, read) : read!;
              const navigation =
                scrolled &&
                scrollNavigationChange(scrolled.before, next.screen, scrolled.container);
              if (navigation)
                throw new ResolutionError({ refuse: 'SCROLL_NAVIGATED', reason: navigation });
              found = await visible(next);
              if (enrich && observation.platformPresence) facts = observation;
              fresh = facts === observation;
            } catch (error) {
              if (enrich) enrichment!.waited = deps.now() - enrichment!.at;
              // A capture cut off or finishing past the deadline is not evidence; judge the ones already made.
              const late =
                error instanceof CaptureDeadline ||
                (error instanceof EvidenceExpired && error.itemExpired);
              // A refused layout read leaves only missing facts: the cheap polls go on.
              const refused =
                enrich &&
                error instanceof ResolutionError &&
                error.code === 'SCREEN_EVIDENCE_INCOMPLETE';
              if (!late && !refused) throw error;
              if (refused && deps.now() < deadline) continue;
              expired = enrich || error instanceof CaptureDeadline;
              break;
            }
            if (enrich) enrichment!.waited = deps.now() - enrichment!.at;
            if (
              !found &&
              scrolled &&
              !scrolled.act.ok &&
              screenSignature(observation.screen) === scrolled.signature
            )
              return failed(
                item,
                1,
                scrolled.act.error ?? 'scroll was not dispatched',
                observation.screen,
                await shoot(item),
              );
            scrolled = undefined;
          }
          if (look && !found) {
            const again = await look.confirm(observation);
            if (again) {
              speakFor(again);
              found = await visible(again);
            }
          }
          if (!found) {
            const cover = look?.rule.hidden(observation.screen);
            if (unsure) throw unresolvedText(item.target.quoted!);
            if (item.precondition) {
              // The read that failure.screen reports, so the words and the controls describe one screen.
              const last = newest ?? observation.screen;
              const covered = last.front === 'dialog';
              const code = 'BLOCK_START_MISSING';
              const start = `the block starts on "${item.target.quoted}", which`;
              const why: Reason = covered
                ? [
                    `${start} QaReN cannot look for while a system dialog is in front of the app`,
                    ...systemDialogWords(last),
                    '; answer or close that dialog on the device, then run again',
                  ]
                : `${start} is not on screen; reach that screen before this block or re-record it`;
              const outcome = failed(
                item,
                1,
                typeof why === 'string' ? `${code}: ${redact(why)}` : [`${code}: `, ...why],
                observation.screen,
                await shoot(item),
                undefined,
                false,
                'TARGET_NOT_FOUND',
              );
              if (covered && outcome.failure) {
                outcome.failure.subreason = 'system-dialog-in-front';
                outcome.failure.suggestion = startCoveredNext(
                  item.line,
                  !navigating && !deps.readOnly,
                );
              }
              return {
                ...outcome,
                refusal: refuseItem(item, { code, message: renderForRun(why, privacy) }),
              };
            }
            if (replayMiss) throw replayMiss;
            // Repeated literal absence on one unchanged screen is an observed result, not uncertainty.
            const unchanged = cover !== undefined || (absent >= 2 && absentScreens.size === 1);
            const reactOnly =
              unchanged && facts && reactOnlyMiss(item.target, facts.screen, absent, waitAttempt);
            // Seen React-only but never classified: report what was observed, with no further capture or media.
            if (!reactOnly && reactOnlyObservations > 0)
              return failed(
                item,
                1,
                reactOnlyTimeout({
                  budgetMs: budget,
                  expired,
                  lastStage:
                    captureStage === 'native-readiness'
                      ? 'readiness'
                      : captureStage?.startsWith('native')
                        ? 'native'
                        : captureStage === 'react-private'
                          ? 'react'
                          : captureStage === 'join-private'
                            ? 'join'
                            : 'unknown',
                  observations,
                  reactOnlyObservations,
                  presenceAttempts: enrichment ? 1 : 0,
                  elapsedMs: deps.now() - waitStarted,
                  enrichmentWaitMs: enrichment?.waited ?? 0,
                  requestedPresenceBudgetMs: enrichment?.budget ?? 0,
                  attempt: waitAttempt,
                }) + (expired ? lineLimitNote(item, 'a screen read finished') : ''),
                observation.screen,
                undefined,
                undefined,
                false,
                'TARGET_NOT_FOUND',
                undefined,
                false,
                false,
                { nameAppAlert: true },
              );
            const reason =
              reactOnly ||
              (cover
                ? `"${item.target.quoted}" did not appear within ${budget / 1000}s; it is under a view that hides it (${coverWords(cover)})`
                : unchanged
                  ? `"${item.target.quoted}" did not appear within ${budget / 1000}s; the screen did not change across ${absent} observations`
                  : ITEM_DEADLINE_EXCEEDED + lineLimitNote(item, 'the target could be decided'));
            // The wait's deadline has passed; a React-only miss still gets one bounded recovery capture.
            const recovering = await recovery(
              item,
              1,
              reason,
              reactOnly ? deps.now() + CAPTURE_BUDGET_MS : undefined,
              reactOnly ? 'covered-target' : 'absent-surface',
            );
            if (recovering === 'accepted') continue items;
            if (recovering === 'retry') continue attempts;
            if (recovering) return recovering;
            if (unchanged) {
              const miss =
                reactOnly || cover
                  ? undefined
                  : presenceMiss(item.target, observation.screen, observation.overlayHits);
              return judged(
                failed(
                  item,
                  1,
                  miss ? `${reason}; ${miss.reason}` : reason,
                  observation.screen,
                  await shoot(item),
                  undefined,
                  false,
                  'TARGET_NOT_FOUND',
                  undefined,
                  !reactOnly,
                  miss?.duplicateId,
                  {
                    nameAppAlert: true,
                    keyboardMiss: reactOnly ? undefined : keyboardMissOf(item),
                  },
                ),
                observation.screen,
              );
            }
            terminalWaitMiss = true;
            usable(observation, item, deadline);
            throw new EvidenceExpired(true);
          }
          // Words that have gone leave nothing to check a cover over.
          const { shot, cover } = counted
            ? {
                shot: await shoot(item),
                cover: deps.coverReads ? ('unchecked' as const) : undefined,
              }
            : await coverNote(item, observation);
          emit({
            ...base(item, 1),
            ...(shot ? { screenshot: shot } : {}),
            ...(cover ? { coverUnproven: cover } : {}),
            ...(alreadyThere ? { reason: ALREADY_ON_SCREEN_REASON } : {}),
            ...(counted ? { reason: seenAfterTapReason(counted.afterMs) } : {}),
            // A hidden pass stores the testID it counted, so a saved block replays under the same rule.
            ...(hiddenPresent
              ? { ...stored({ id: item.target.quoted! }), reason: redact(HIDDEN_PRESENT_REASON) }
              : wrapperPresent?.testID
                ? // The wrapper's id, not the field's: a saved block replays against what the native capture shows.
                  {
                    ...stored({ id: wrapperPresent.testID }),
                    reason: redact(WRAPPER_PRESENT_REASON),
                  }
                : counted
                  ? stored(counted.selector)
                  : targetSelector(item.target, observation)),
            // Last: a patched save writes this row back, so a line in words keeps its saved selector, or none if private.
            ...(item.stored ? { selector: stored(item.stored).selector } : {}),
            outcome: 'pass',
          });
          continue items;
        }

        if (item.kind === 'scroll' && item.until) {
          resolvedBy = item.until.quoted === undefined ? 'jev' : resolvedBy;
          const deadline = itemDeadline!;
          const held = cached?.item === item ? cached : undefined;
          let observation =
            held?.observation ?? (await captureOnce(item, false, false, 'resolve', deadline));
          cached = undefined;
          const heldRead = observation;
          if (look) observation = await lookAgain(look, deadline, observation);
          const nextRead = () =>
            look ? lookAgain(look, deadline) : captureOnce(item, false, false, 'resolve', deadline);
          const sideways =
            item.direction === 'left' || item.direction === 'right' ? item.direction : undefined;
          // The sideways list this step drags, bound on the first drag; each later drag proves it again.
          let owner: Element | undefined;
          const ownerNow = (screen: Screen) => {
            const current = horizontalScrollOwner(item.until!, screen);
            if (typeof current === 'string') return current;
            return !owner || sameScrollOwner(owner, current, screen) ? current : 'other-row';
          };
          let beforeScroll: { screen: Screen; container: Element | undefined } = {
            screen: observation.screen,
            container: sideways ? undefined : scrollUntilContainer(item.until, observation.screen),
          };
          const probe = visibilityProbe(item, deadline, (screen) => {
            const dragged = beforeScroll.container;
            const navigation = scrollNavigationChange(
              beforeScroll.screen,
              screen,
              dragged,
              sideways && dragged ? (later) => sameScrollOwner(dragged, later, screen) : undefined,
            );
            if (navigation)
              throw new ResolutionError({ refuse: 'SCROLL_NAVIGATED', reason: navigation });
          });
          // A target placed in this step's list that capture order alone reads as covered, as by an
          // empty iOS screen container listed after the list, is reached when its own live hit read
          // says so; every other read keeps it unreached.
          const reachedLive = async (
            observation: Observation,
            direction: 'left' | 'right',
          ): Promise<boolean> => {
            if (deps.platform !== 'ios' || !deps.hitProbe) return false;
            const screen = observation.screen;
            const row = ownerNow(screen);
            const matches = exactIdentities(screen, item.until!, 'scroll');
            if (typeof row === 'string' || matches.length !== 1) return false;
            const { element } = matches[0];
            if (
              element.offscreen ||
              behindAppAlert(element, screen) ||
              !ancestorsOf(element).includes(row) ||
              horizontalPlacement(item.until!, screen, row, direction)?.placed !== true ||
              !scrollTargetCovered(element, screen, observation.overlayHits)
            )
              return false;
            return (
              (await readHitWithReason(item, observation, element, deadline)).result === 'hittable'
            );
          };
          let replayMiss: ResolutionError | undefined;
          let unsure = false;
          const visible = async (s: Observation, initial?: ScreenDecision): Promise<boolean> => {
            let observed;
            try {
              observed = await probe(s, initial);
            } catch (error) {
              if (
                !(error instanceof ResolutionError) ||
                error.code !== 'REPLAY_SELECTOR' ||
                item.until!.exact !== 'id' ||
                deps.now() >= deadline
              )
                throw error instanceof EvidenceExpired && error.itemExpired && replayMiss
                  ? replayMiss
                  : error;
              replayMiss = error;
              observation = s;
              return false;
            }
            observation = observed.observation;
            unsure = observed.unsure === true;
            targetPending = !observed.found;
            if (
              !observed.found &&
              sideways &&
              !unsure &&
              (await reachedLive(observation, sideways))
            ) {
              targetPending = false;
              return true;
            }
            // Sideways, a found target must also have its centre in the visible part of the list this
            // step drags, so the next line acts on it. One in view outside every sideways list before
            // any drag has nothing to place; once a list was dragged, a match outside it was not
            // reached by this step. In another list, or more than one, it has not been reached.
            // A target with no exact identity (a model-resolved phrase) or several carriers in the
            // list has no one centre to place, so the probe's answer stands.
            if (observed.found && sideways) {
              const row = ownerNow(observation.screen);
              const placed =
                typeof row === 'string'
                  ? (row === 'not-in-row' && !owner) ||
                    (row !== 'other-row' &&
                      exactIdentities(observation.screen, item.until!, 'scroll').length === 0)
                  : horizontalPlacement(item.until!, observation.screen, row, sideways)?.placed !==
                    false;
              if (!placed) {
                targetPending = true;
                return false;
              }
            }
            return observed.found;
          };
          let found = await visible(
            observation,
            observation === heldRead ? held?.decision : undefined,
          );
          let attempts = 0;
          // The last vertical drag, and whether any so far turned back over the target. A short list can glide
          // further than it shows, so once a target was passed no later drag may glide over it again. `short` is that of
          // nextUntilDrag.
          let lastDrag: { direction: 'down' | 'up'; turned: boolean; short: boolean } | undefined;
          // Sideways drags whose list content moved, stayed still, or could not be compared.
          const motion = { moved: 0, still: 0, unknown: 0 };
          let container = sideways
            ? undefined
            : scrollUntilContainer(item.until, observation.screen);
          // Before blaming the app: a stored selector's miss re-walks, and unresolved text or an
          // expired capture refuses with its own cause, as the loop's end does. A cover is the better cause than
          // a miss of a line that is not walked again, or than unresolved text, whose recovery could press the cover.
          const unreached = async (
            reason: string,
            { cover, openAlert }: { cover?: ListCover; openAlert?: true } = {},
          ): Promise<WalkOutcome> => {
            // Only a replay that sent nothing can start over; otherwise a cover or alert is the cause.
            if (replayMiss && (!(cover || openAlert) || (replay && !mutationStarted))) {
              if (cover) sequence.coverWaited = { operation: operationFor(item.line), by: cover };
              throw replayMiss;
            }
            if (openAlert) endedAtAlert = true;
            if (unsure && !cover) throw unresolvedText(item.until!.quoted!);
            usable(observation, item, deadline);
            const outcome = judged(
              failed(
                item,
                Math.max(attempts, 1),
                reason,
                observation.screen,
                await shoot(item),
                undefined,
                false,
                cover ? undefined : 'TARGET_NOT_FOUND',
                undefined,
                false,
                false,
                { listCovered: cover !== undefined, openAlert },
              ),
              observation.screen,
            );
            if (cover && outcome.failure) outcome.failure.suggestion = LIST_COVERED_NEXT;
            return withCause(
              outcome,
              cover ? 'scroll_container_unreachable' : 'scroll_target_absent',
            );
          };
          const waited =
            sequence.coverWaited?.operation === operationFor(item.line)
              ? sequence.coverWaited.by
              : undefined;
          // The cover named over the list, and since when: a loading or closing view may leave by itself. It holds until a
          // read shows it gone, since a drag would land on it.
          let covered: { by: ListCover; since: number } | undefined = waited && {
            by: waited,
            since: -Infinity,
          };
          // Before the first drag, what changed while a cover was there is not this step's doing. After one it may be.
          const uncovered = async (read: Observation): Promise<boolean> => {
            if (!attempts) {
              container = sideways ? undefined : scrollUntilContainer(item.until!, read.screen);
              beforeScroll = { screen: read.screen, container };
            }
            return visible(read);
          };
          const overList = (cover: Element | undefined): string =>
            cover ? `; a view over the list hides its words (${coverWords(cover)})` : '';
          // The drag this step sends next, or the reason why it has none.
          const nextDrag = async (cover?: Element): Promise<UntilDrag | string> => {
            const target = item.until!;
            if (!sideways) {
              const { screen } = observation;
              const heading = verticalScroll(item.direction);
              const drag = nextUntilDrag(target, screen, heading, lastDrag?.short);
              const within = bandFor(item, target, drag.room);
              // Android's drag cannot hold still before it lifts, so a distance would not place the target.
              const placement =
                deps.platform === 'ios' && within
                  ? scrollUntilPlacement(target, screen, within)
                  : undefined;
              const direction = placement?.direction ?? drag.direction;
              const list = scrollUntilContainer(target, screen);
              return { list, direction, distance: placement?.distance, within, short: drag.short };
            }
            let current: ReturnType<typeof ownerNow> = ownerNow(observation.screen);
            if (typeof current === 'string')
              return `TARGET_NOT_FOUND: "${target.phrase}" ${SIDEWAYS_MISS[current]}; ${sentSoFar(attempts, motion)}`;
            owner ??= current;
            const behindAlert = behindAppAlert(current, observation.screen);
            let band = sidewaysUntilBand(target, current, observation.screen, sideways);
            if (
              !behindAlert &&
              deps.platform === 'ios' &&
              deps.hitProbe &&
              band.status === 'overlay-cut' &&
              (!band.band || scrollBandTooSmall(band.band, 'horizontal'))
            ) {
              const ground = await sidewaysGround(item, deadline, ownerNow);
              observation = ground.observation;
              if (ground.owner && ground.band) {
                current = ground.owner;
                band = ground.band;
              }
            }
            scrollBands.set(item.line, band);
            const within = sidewaysDragBand(band);
            if (!within)
              return `TARGET_NOT_FOUND: the list holding "${target.phrase}" ${behindAlert ? "is behind the app's alert" : band.status === 'overlay-cut' ? 'is covered' : 'has no room for a sideways drag'}${overList(cover)}; ${sentSoFar(attempts, motion)}`;
            const placement = horizontalPlacement(target, observation.screen, current, sideways);
            return {
              list: current,
              direction: placement?.direction ?? sideways,
              distance: placement?.distance,
              within,
              short: false,
            };
          };
          while (!found && attempts < SCROLL_ATTEMPTS && deps.now() < deadline) {
            if (observation.screen.front === 'dialog') throw dialogInFront(item.until.phrase);
            // A drag that starts and ends on one button can press it. Where a finger lands in a still
            // area is not predicted, so only a drag in a scrolling area of the alert is sent.
            if (deps.platform === 'android' && appAlertProven(observation.screen)) {
              // A picture of the alert can move a vertical drag's band to another list, so ask the
              // list of the screen nextDrag cuts the band from.
              const area = sideways
                ? ownerNow(observation.screen)
                : scrollUntilContainer(
                    item.until,
                    nextUntilDrag(
                      item.until,
                      observation.screen,
                      verticalScroll(item.direction),
                      lastDrag?.short,
                    ).room,
                  );
              const at = areaAtAlert(
                typeof area === 'string' ? undefined : area,
                observation.screen,
              );
              if (at !== 'scrolls') return await unreached(APP_ALERT_SEEN, { openAlert: true });
            }
            const cover = look?.rule.blocks?.(observation.screen, lastDrag?.short);
            if (look && cover) {
              if (coverWaitMs < WAIT_BUDGET_MS) {
                const from = deps.now();
                await pause(Math.min(WAIT_POLL_MS, Math.max(0, deadline - from)));
                if (deps.now() >= deadline) throw replayMiss ?? new EvidenceExpired(true);
                observation = await nextRead();
                coverWaitMs += deps.now() - from;
                found = await uncovered(observation);
                continue;
              }
              const again = await look.confirm(observation);
              if (again) {
                speakFor(again);
                found = await uncovered(again);
                continue;
              }
            }
            // A drag that expires before dispatch was never sent: the retry starts from this state.
            const unsent = { owner, beforeScroll, lastDrag };
            const listed = observation.screen.elements.some(isScrollContainer);
            const known = namedCovers.get(operationFor(item.line));
            let next = (listed || known) && !waited ? await nextDrag(cover) : undefined;
            const over = waited
              ? undefined
              : await listCovered(
                  item.until,
                  observation.screen,
                  typeof next === 'string' ? undefined : next,
                  covered !== undefined,
                  known,
                );
            if (over === 'clear') covered = undefined;
            else if (over) covered = { by: over, since: covered?.since ?? deps.now() };
            if (covered && (listed || known)) namedCovers.set(operationFor(item.line), covered.by);
            if (covered) {
              const until = Math.min(covered.since + WAIT_BUDGET_MS, deadline);
              if (deps.now() + WAIT_POLL_MS >= until) {
                scrollBands.set(item.line, { status: 'unreachable' });
                // Without the await, a miss that unreached throws would skip the catch that re-walks the line.
                return await unreached(coveredReason(covered.by, attempts), { cover: covered.by });
              }
              ({ owner } = unsent);
              await pause(WAIT_POLL_MS);
              observation = await captureOnce(item, false, false, 'resolve', deadline);
              // Nothing was sent since the last read, so what changed on the screen is not this step's doing.
              container = sideways
                ? undefined
                : scrollUntilContainer(item.until, observation.screen);
              beforeScroll = { screen: observation.screen, container };
              found = await visible(observation);
              continue;
            }
            next ??= await nextDrag(cover);
            if (typeof next === 'string') {
              const stopped = unreached(next);
              return replayMiss ? await stopped : stopped;
            }
            const { direction, distance, within, short } = next;
            const row = sideways && next.list;
            let endAtRest: EndAtRest = distance !== undefined;
            if (direction === 'up' || direction === 'down') {
              const turned =
                lastDrag !== undefined && (lastDrag.turned || lastDrag.direction !== direction);
              if (endAtRest && turned) endAtRest = 'always';
              lastDrag = { direction, turned, short };
            }
            beforeScroll = { screen: observation.screen, container: row || container };
            const send = (context: QaDispatchContext) =>
              deps.scroll(direction, context, distance, within, endAtRest);
            const beforeSignature = screenSignature(observation.screen);
            const before = observation.screen;
            let act: ActResult;
            try {
              act = await mutate(item, observation, 'scroll', send, deadline);
            } catch (error) {
              if (isAbort(error)) throw error;
              if (!(error instanceof EvidenceExpired) || error.itemExpired)
                throw error instanceof EvidenceExpired && error.itemExpired && replayMiss
                  ? replayMiss
                  : error;
              metric('refresh', observation);
              ({ lastDrag } = unsent);
              if (sideways) ({ owner, beforeScroll } = unsent);
              await pause(Math.min(WAIT_POLL_MS, Math.max(0, deadline - deps.now())));
              if (deps.now() >= deadline) throw replayMiss ?? new EvidenceExpired(true);
              observation = await nextRead();
              found = await visible(observation);
              continue;
            }
            attempts += 1;
            await pause(Math.min(WAIT_POLL_MS, Math.max(0, deadline - deps.now())));
            if (deps.now() >= deadline) throw replayMiss ?? new EvidenceExpired(true);
            observation = await nextRead();
            if (row) {
              const rebound = sameScrollOwnerIn(row, observation.screen);
              motion[
                rebound ? horizontalMotion(row, rebound, before, observation.screen) : 'unknown'
              ] += 1;
            }
            found = await visible(observation);
            const moved = screenSignature(observation.screen) !== beforeSignature;
            if (!act.ok && !moved)
              return failed(
                item,
                attempts,
                (act.error ?? 'scroll was not dispatched') +
                  overList(look?.rule.blocks?.(observation.screen, lastDrag?.short)),
                observation.screen,
                await shoot(item),
                undefined,
                false,
                false,
              );
          }
          if (look && !found && deps.now() < deadline) {
            const again = await look.confirm(observation);
            if (again) {
              speakFor(again);
              found = await visible(again);
            }
          }
          if (!found && replayMiss) throw replayMiss;
          if (!found && unsure) throw unresolvedText(item.until.quoted!);
          if (!found) usable(observation, item, deadline);
          if (found) {
            const shot = await shoot(item);
            emit({
              ...base(item, Math.max(attempts, 1)),
              ...(shot ? { screenshot: shot } : {}),
              ...(item.stored ? stored(item.stored) : targetSelector(item.until, observation)),
              outcome: 'pass',
            });
            continue items;
          }
          const cover = look?.rule.hidden(observation.screen);
          return unreached(
            (sideways
              ? `TARGET_NOT_FOUND: "${item.until.phrase}" did not come into view after ${attempts} sideways scrolls; ${sentSoFar(attempts, motion)}`
              : `"${item.until.phrase}" did not come into view after ${SCROLL_ATTEMPTS} scrolls`) +
              (cover ? `; it is under a view that hides it (${coverWords(cover)})` : ''),
          );
        }

        // press · fill · back · dialog: snapshot → resolve → act → read-back → snapshot → diff rule
        let outcome: WalkOutcome | undefined;
        let fellBack = false;
        let fillIdentity: string | undefined;
        let typedUnverified = false;
        let again = false;
        let scrolled = 0;
        // Set once a clearance drag was withheld; the step then sends no scroll of any origin.
        let withheldDrag: WithheldDrag | undefined;
        let scrollOrigin: NonNullable<
          WalkerTimingDiagnostic['clearanceDiagnostic']
        >['scrollOrigin'] = null;
        let scrollDirection: 'up' | 'down' | null = null;
        // The hidden-text fallback's button with a test id is pressed through the refused-identity binding.
        let refusedIdentity: Element | undefined = unnamedArmed() ? undefined : hiddenTap?.element;
        // Plain-scroll attempts that dispatched cleanly onto complete, unchanged app captures.
        let stillScrolls = 0;
        let overflowScrolls = 0;
        let scrollRefused = false;
        let keyboardAttempted = false;
        const centreChanged = (current: Element | undefined): boolean | null => {
          const originalFrame = refusedIdentity && elementFrame(refusedIdentity);
          const currentFrame = current && elementFrame(current);
          const centres =
            originalFrame && currentFrame
              ? [
                  originalFrame.x + originalFrame.width / 2,
                  originalFrame.y + originalFrame.height / 2,
                  currentFrame.x + currentFrame.width / 2,
                  currentFrame.y + currentFrame.height / 2,
                ]
              : undefined;
          return centres?.every(Number.isFinite)
            ? centres[0] !== centres[2] || centres[1] !== centres[3]
            : null;
        };
        const captureBeforeDispatch = (): Promise<Observation> =>
          (item.kind === 'press' || item.kind === 'fill') &&
          (scrolled || sequence.momentum || fillIdentity !== undefined)
            ? settledCapture(item)
            : capture(item);
        const maxAttempts = recovered.has(item) || opts.singleAttempt ? 1 : 2;
        for (let attempt = 1; attempt <= maxAttempts && !outcome; attempt += 1) {
          interruptionWithheld = undefined;
          currentAttempt = attempt;
          pressAct = undefined;
          pressSelector = undefined;
          pressNeedsReadback = false;
          overlayRows.delete(item.line);
          scrollBands.delete(item.line);
          groundProofs.delete(item.line);
          let plainBand: PlainScrollBand | undefined;
          const { coveredBy: _previousCover, ...selectionFacts } = targetRows.get(item.line) ?? {};
          targetRows.set(item.line, selectionFacts);
          coverGaps.delete(item.line);
          coverTargets.delete(item.line);
          raisedCovers.delete(item.line);
          // The scrolls sent before the last reading of every view: one that named no raised view is the only one for the
          // place a scroll leaves the target, however it moves by itself.
          let lookedAfter: number | undefined;
          // A failed recheck keeps the last hold unless a scroll has moved the target.
          let raised: { after: number; cover: RaisedHold } | undefined;
          let selectionTarget: Element | undefined;
          let selectionDeadline = Infinity;
          let selectionStartedAt = 0;
          const settling = (item.kind === 'press' || item.kind === 'fill') && sequence.momentum;
          // An armed unnamed press is proven on a read of its own, never on a held one.
          const held = cached?.item === item && !settling && !unnamedArmed() ? cached : undefined;
          let before: Observation = held?.needsLabelProvenance
            ? await enrichLabelProvenance(held.observation, item)
            : (held?.observation ?? (await captureBeforeDispatch()));
          cached = undefined;
          const next = block.items[block.items.indexOf(item) + 1];
          if (
            attempt > 1 &&
            item.kind !== 'dialog' &&
            item.kind !== 'press' &&
            before.screen.front === 'dialog' &&
            next?.kind === 'dialog'
          ) {
            const shot = await shoot(item);
            emit({
              ...base(item, attempt),
              ...(shot ? { screenshot: shot } : {}),
              outcome: 'pass',
              reason: redact(
                'the previous attempt took effect after its readback: a system dialog is in front, and the next step owns it',
              ),
            });
            continue items;
          }
          let ref: string | undefined;
          const marginScrollRefusal = async (): Promise<WalkOutcome> =>
            failed(
              item,
              attempt,
              `keyboard clearance: the target moved out of reach after the keyboard was hidden; nothing was scrolled after it${await coverText(item)}`,
              before.screen,
              await shoot(item),
              ref,
              false,
              'TARGET_NOT_FOUND',
            );
          let element: Element | undefined;
          // A press on the front app alert's one action, or the action a dialog line answers it by.
          let alertAction: Element | undefined;
          let initial = held?.decision;
          let freshness = attempt === 1 ? 1 : 0;
          let occluded: 'up' | 'down' | undefined;
          // Set once a clearance scroll left an inferred overlay: the press goes out live-hit-strict.
          let liveHit: Readonly<CentreCoverageDiagnostic> | undefined;
          // The centre verdict that asked for the clearance scroll.
          let clearanceCoverage: Readonly<CentreCoverageDiagnostic> | null = null;
          let clearance: number | undefined;
          let within: NativeNode['rect'];
          let scrollNeedsReadback = false;
          let scrollError: string | undefined;
          const keyboardAfterScroll = (phrase: string) =>
            `${scrollError ? `${scrollError}; ` : ''}"${phrase}" stayed off screen after ${scrolled === 1 ? 'one scroll' : `${scrolled} scrolls`}; covered by keyboard`;
          let scrollPresenceRead = false;
          let keyboardMarginPresenceRead = false;
          // The target that settled after this attempt's keyboard dismissal; the tap goes to it or nowhere.
          let keyboardBound: { target: Element; frame: string; scrolled: number } | undefined;
          // The unnamed button this read only located, and why no scroll was sent for it.
          let hiddenStop:
            | (NonNullable<ReturnType<typeof hiddenTextUnnamedLocated>> & {
                withheld?: WithheldDrag;
              })
            | undefined;
          const dismissResolvedTarget = async (
            target: Element,
            forFirstTouch = false,
          ): Promise<boolean> => {
            itemKeyboardAttempted = true;
            keyboardAttempted = true;
            const dismissal: { via: 'native-control' | 'js' | 'none' } = { via: 'none' };
            await mutate(item, before, 'dismiss-keyboard', async (context) => {
              dismissal.via = await deps.dismissKeyboard!(context);
              return { ok: true, proven: false };
            });
            // An unnamed button has no identity to settle on: the screen settles, then its last read proves it.
            const settled = unnamedArmed()
              ? { observation: await settledCapture(item) }
              : await settledTarget(item, target);
            // Set before a target that did not settle ends the line, so its row says why the keyboard is gone.
            if (forFirstTouch)
              firstTouchTaken = dismissal.via !== 'none' && latest.keyboardVisible === false;
            if ('frames' in settled) {
              if (latest.front === 'dialog') {
                // The repeat after recovery may hide the keyboard only where this hide did not.
                if (dismissal.via === 'none') itemKeyboardAttempted = false;
                throw dialogInFront(item.kind === 'press' ? item.target.phrase : undefined);
              }
              outcome = failed(
                item,
                attempt,
                [
                  'the target (',
                  {
                    app: identityText(target),
                    ...(concealsScreen(latest) ? { withheld: MASK } : {}),
                  },
                  `) did not settle across ${settled.frames.length} captures (${settled.frames.join(' | ')}); it was not dispatched; keyboard after dismissal: ${latest.keyboardVisible === true ? 'visible' : latest.keyboardVisible === false ? 'hidden' : 'unknown'}${KEYBOARD_DISMISSED}`,
                ],
                latest,
                await shoot(item),
              );
              return false;
            }
            before = settled.observation;
            if (dismissal.via !== 'none' && before.screen.keyboardVisible !== true)
              keyboardCleared = dismissal.via;
            deps.note?.(
              `keyboard-clearance ${JSON.stringify({ line: item.line, via: dismissal.via, hidden: before.screen.keyboardVisible === false })}`,
            );
            if ('frame' in settled) keyboardBound = { target, frame: settled.frame, scrolled };
            initial = undefined;
            return true;
          };
          let act: ActResult;
          for (;;) {
            let prompt: { label: string } | undefined;
            try {
              usable(before, item);
              if (item.kind === 'press' || item.kind === 'fill') {
                if (item.target.quoted === undefined) resolvedBy = 'jev';
                // The unnamed button is pressed by the reference of the presence read just taken, or not at all.
                const unnamed = unnamedArmed()
                  ? hiddenTextUnnamedButton(item.target, before.screen)
                  : undefined;
                if (unnamed && hiddenTap) hiddenTap.frame = frameText(elementFrame(unnamed)!);
                // Only located: the step's one clearance scroll, then the next presence read proves it again.
                hiddenStop =
                  unnamedArmed() && !unnamed && occluded === undefined
                    ? hiddenTextUnnamedLocated(item.target, before.screen)
                    : undefined;
                if (hiddenStop && hiddenTap) {
                  hiddenTap.frame = frameText(elementFrame(hiddenStop.element)!);
                  const spent = hiddenTap.scrolled || scrolled || withheldDrag;
                  const offscreen = spent
                    ? undefined
                    : offscreenClearance(hiddenStop.element, before.screen);
                  const clearing = spent
                    ? undefined
                    : (offscreen && { ...offscreen, withheld: undefined }) ||
                      locatedClearance(hiddenStop.element, before.screen, hiddenStop.cover);
                  if (clearing?.direction && clearing.band) {
                    occluded = clearing.direction;
                    within = clearing.band;
                    clearance = clearing.distance;
                    scrollOrigin = offscreen ? 'offscreen-resolution' : 'centre-covered';
                  } else hiddenStop.withheld = clearing?.withheld;
                  // Value-free: causes, the path, a container's presence, frames and the withheld kind only.
                  deps.note?.(
                    `located-clearance ${JSON.stringify({
                      line: item.line,
                      located: true,
                      cutOff: hiddenStop.cutOff,
                      covered: hiddenStop.covered,
                      path: spent ? null : offscreen ? 'offscreen' : 'covered',
                      container: !!ancestorsOf(hiddenStop.element).find(isScrollContainer),
                      band: clearing?.band ?? null,
                      direction: clearing?.direction ?? null,
                      trimmedBy: clearing?.trimmedBy ?? [],
                      withheld: clearing ? (clearing.withheld ?? null) : 'one-scroll-spent',
                    })}`,
                  );
                } else if (unnamedArmed() && !unnamed)
                  deps.note?.(
                    `located-clearance ${JSON.stringify({ line: item.line, located: false })}`,
                  );
                // The pending fresh decision is taken on this observation, and only with the app in front;
                // recovery answers any other surface, as on a first refusal.
                const fresh = redecide instanceof ResolutionError ? redecide : undefined;
                if (fresh && before.screen.front !== 'app') {
                  redecide = 'spent';
                  throw fresh;
                }
                const decision = unnamedArmed()
                  ? {
                      resolvedBy,
                      target: unnamed
                        ? { ref: unnamed.ref, element: unnamed }
                        : {
                            refuse: 'TARGET_NOT_FOUND',
                            reason: 'the unnamed button no longer resolves',
                          },
                    }
                  : refusedIdentity
                    ? {
                        resolvedBy,
                        target: bindDispatchIdentity(
                          item,
                          before.screen,
                          refusedIdentity,
                          item.kind === 'press' && !hiddenTap,
                        ),
                      }
                    : await decide(before, undefined, item, Infinity, initial);
                if (fresh) redecide = 'spent';
                initial = undefined;
                resolvedBy = decision.resolvedBy === 'jev' ? 'jev' : resolvedBy;
                const binding =
                  item.kind === 'fill' &&
                  fillIdentity !== undefined &&
                  refusedIdentity === undefined
                    ? bindFillIdentity(item, before.screen, fillIdentity)
                    : undefined;
                const prepared: Resolution =
                  occluded !== undefined
                    ? { scroll: occluded }
                    : refusedIdentity !== undefined || unnamedArmed()
                      ? decision.target!
                      : fillIdentity !== undefined
                        ? binding?.kind === 'strict'
                          ? binding.strict
                          : {
                              refuse: 'TARGET_NOT_FOUND',
                              reason: 'the original input identity no longer resolves uniquely',
                            }
                        : decision.target!;
                let decided = await probeDuplicates(item, before, prepared);
                if (
                  item.kind === 'press' &&
                  item.target.quoted !== undefined &&
                  deps.platform === 'ios' &&
                  deps.dismissKeyboard &&
                  'refuse' in decided &&
                  decided.refuse === 'TARGET_NOT_FOUND' &&
                  decided.missing &&
                  before.screen.keyboardVisible === true &&
                  before.screen.front === 'app' &&
                  !(launchWait && launchWait.afterTap === undefined && !launchWait.stored) &&
                  !itemKeyboardAttempted &&
                  !keyboardAttempted &&
                  !promptPress
                ) {
                  before = await enrichLabelProvenance(
                    await captureOnce(item, false, false, 'modal'),
                    item,
                  );
                  const refreshed = await decide(before, undefined, item);
                  decided = await probeDuplicates(item, before, refreshed.target!);
                  const modal = modalCoverDiagnostic(before.screen);
                  if (
                    'refuse' in decided &&
                    decided.refuse === 'TARGET_NOT_FOUND' &&
                    decided.missing &&
                    before.screen.keyboardVisible === true &&
                    before.screen.front === 'app' &&
                    modal?.refused === 'modal-count' &&
                    modal.modalCount === 0
                  ) {
                    itemKeyboardAttempted = true;
                    keyboardAttempted = true;
                    const dismissal: { via: 'native-control' | 'js' | 'none' } = { via: 'none' };
                    await mutate(item, before, 'dismiss-keyboard', async (context) => {
                      dismissal.via = await deps.dismissKeyboard!(context);
                      return { ok: true, proven: false };
                    });
                    before = await settledCapture(item);
                    if (dismissal.via !== 'none' && before.screen.keyboardVisible === false)
                      keyboardCleared = dismissal.via;
                    deps.note?.(
                      `keyboard-clearance ${JSON.stringify({ line: item.line, via: dismissal.via, hidden: before.screen.keyboardVisible === false })}`,
                    );
                    initial = undefined;
                    continue;
                  }
                }
                if (
                  'refuse' in decided &&
                  decided.refuse === 'TARGET_NOT_FOUND' &&
                  decided.missing
                ) {
                  const spelled = asPromptSpells(item, before.screen, deps.platform);
                  const prepared = spelled && prepareTarget(spelled, before.screen);
                  if (prepared && !('question' in prepared))
                    decided = await probeDuplicates(spelled, before, prepared);
                }
                if (item.kind === 'press' && deps.platform === 'ios') {
                  // Every read of the step passes here before a press. An outcome ends the step; a throw would
                  // reach recovery, the hidden-text fallback or the replay miss, and each can press again.
                  const chosen = chosenPromptControl(before.screen, decided);
                  if (chosen && navigating)
                    throw new ResolutionError(
                      deps.readOnly
                        ? {
                            refuse: IOS_OWNER_PROMPT_REFUSAL.code,
                            reason: IOS_OWNER_PROMPT_REFUSAL.message,
                          }
                        : NAVIGATION_ONLY_DIALOG,
                    );
                  const title = promptTitle(before.screen);
                  if (
                    promptPress &&
                    !(chosen && title === promptPress.title && chosen.label === promptPress.label)
                  ) {
                    outcome = failed(
                      item,
                      attempt,
                      promptPress.refusal ??
                        'the system prompt this step chose a button on is gone or changed; nothing was tapped',
                      before.screen,
                      await shoot(item),
                    );
                    break;
                  }
                  if (chosen) {
                    if (!chosen.label || nativeTypeOf(chosen) === 'Alert') {
                      outcome = failed(
                        item,
                        attempt,
                        "the target is a part of the system prompt that is not a labelled button; nothing was tapped; quote one of the prompt's buttons",
                        before.screen,
                        await shoot(item),
                      );
                      break;
                    }
                    prompt = { label: chosen.label };
                    promptPress ??= { ...(title !== undefined ? { title } : {}), ...prompt };
                  }
                }
                targetRows.set(item.line, {
                  ...targetRows.get(item.line),
                  ...('collapsed' in decided && decided.collapsed
                    ? { collapsed: decided.collapsed }
                    : {}),
                  ...('candidateExclusions' in decided && decided.candidateExclusions
                    ? { candidateExclusions: decided.candidateExclusions }
                    : {}),
                });
                occluded = undefined;
                let resolution: Exclude<Resolution, { refuse: string }>;
                if ('refuse' in decided) {
                  // A stored testID can name a field only React lists, or none: both reach the walk's fallbacks.
                  const unresolved =
                    decided.refuse === 'TARGET_NOT_FOUND' || decided.refuse === 'REPLAY_SELECTOR';
                  const fallback =
                    unresolved &&
                    item.kind === 'fill' &&
                    deps.typeFocused &&
                    !fellBack &&
                    refusedIdentity === undefined
                      ? keyboardFallbackTarget(item, before.screen)
                      : undefined;
                  if (
                    !fallback &&
                    item.kind === 'fill' &&
                    unresolved &&
                    item.target.quoted !== undefined &&
                    item.target.exact !== 'text' &&
                    before.screen.keyboardVisible === true &&
                    deps.typeFocused &&
                    deps.reactFocused &&
                    !fellBack &&
                    refusedIdentity === undefined
                  ) {
                    fellBack = true;
                    const proven = await typeIntoProvenFocus(item, attempt, before);
                    if (proven === 'typed') {
                      typedUnverified = true;
                      break;
                    }
                    if (proven) {
                      outcome = proven;
                      break;
                    }
                  }
                  // The fallback's binding found no single eligible button: terminal, without recovery.
                  // After a withheld drag it also says why nothing was scrolled.
                  if (
                    item.kind === 'press' &&
                    hiddenTap?.element &&
                    (refusedIdentity || unnamedArmed())
                  ) {
                    hiddenTap.unbound = true;
                    // Only a cause this read shows is named, cause first and the app change second.
                    const after = hiddenTap.scrolled ? ' after one scroll' : '';
                    const unheld =
                      hiddenStop?.withheld === 'no-scroll-area'
                        ? ', and no scroll area holds it'
                        : hiddenStop?.withheld === 'no-free-part'
                          ? `, and ${WITHHELD_DRAG['no-free-part']}`
                          : '';
                    const stop = hiddenStop?.cutOff
                      ? `its unnamed button at ${hiddenTap.frame} is cut off by its scroll area${after}${unheld}, so nothing was tapped. Scroll it fully into view before this step, or give the button an accessibilityLabel`
                      : hiddenStop?.covered
                        ? `the centre of its unnamed button at ${hiddenTap.frame} is under another element${after}${unheld}, so nothing was tapped. Scroll it clear before this step, or give the button an accessibilityLabel`
                        : undefined;
                    const lost =
                      hiddenTap.id !== undefined
                        ? `its button ${buttonId(hiddenTap.id, privacy)} no longer resolved uniquely to an eligible button on the next read, so nothing was tapped`
                        : (stop ??
                          `its unnamed button no longer resolved to exactly one element on the next read${after}, so nothing was tapped`);
                    throw new ResolutionError({
                      refuse: 'TARGET_NOT_FOUND',
                      reason: `"${item.target.quoted}" is text hidden from accessibility; ${lost}${withheldDrag ? `; ${stayedCovered(item.target.phrase, withheldDrag)}${await coverText(item)}` : ''}`,
                    });
                  }
                  if (!fallback || item.kind !== 'fill') {
                    // With the gap closed, this Tap would still end at the withheld judgment: name that first.
                    if (
                      item.kind === 'press' &&
                      UNDECIDED_TAP.has(decided.refuse) &&
                      unreadSecure()
                    )
                      throw unreadSecureWithheld();
                    // After a withheld drag, a refused rebinding says why nothing was scrolled.
                    const reason = withheldDrag
                      ? decided.reason.replace(
                          /stayed off screen after one scroll$/,
                          `${stayedCovered(item.target.phrase, withheldDrag)}${await coverText(item)}`,
                        )
                      : decided.reason;
                    const refusal = keyboardBound
                      ? { ...decided, reason: `${reason}${KEYBOARD_DISMISSED}` }
                      : itemKeyboardAttempted
                        ? {
                            ...decided,
                            reason: `${reason}; ${before.screen.keyboardVisible === false ? 'the keyboard was hidden and the target is still not found' : 'the keyboard could not be hidden'}`,
                          }
                        : { ...decided, reason };
                    // The one fresh decision says so in its refusal, wherever that refusal is reported.
                    const error = new ResolutionError(
                      fresh
                        ? {
                            ...refusal,
                            reason: `${refusal.reason.replace(/\.$/, '')}; decided again on a fresh read`,
                          }
                        : refusal,
                    );
                    if (item.kind === 'press' && !refusedIdentity && !unnamedArmed()) {
                      ordinaryTapRefusal = {
                        error,
                        observation: before.id,
                        exclusions: decided.candidateExclusions,
                        before,
                      };
                      if (
                        deps.platform === 'android' &&
                        deps.note &&
                        !opts.login &&
                        opts.recover !== false &&
                        (item.declared ?? item.target).quoted !== undefined &&
                        (decided.refuse === 'TARGET_NOT_FOUND' ||
                          decided.refuse === 'REPLAY_SELECTOR') &&
                        !itemDispatched &&
                        (sequence.authorizations ?? 0) === itemStartAuthorizations &&
                        !currentInputs()?.hasInputs
                      ) {
                        const operationId = operationFor(item.line);
                        if (!pressMisses.has(operationId)) {
                          pressMisses.set(operationId, undefined);
                          try {
                            const miss = pressSelectorMiss({
                              line: item.line,
                              operationId,
                              pass: pressPass(item),
                              read: before,
                              held: held?.observation.id,
                              target: item.target,
                              declared: item.declared,
                              refusal: decided,
                            });
                            deps.note(`${PRESS_SELECTOR_MISS} ${JSON.stringify(miss)}`);
                            pressMisses.set(operationId, miss.observation);
                          } catch (noteError) {
                            // Passive: only cancellation leaves this refusal's path.
                            if (isAbort(noteError)) throw noteError;
                          }
                        }
                      }
                    }
                    throw error;
                  }
                  fellBack = true;
                  fillIdentity = fallback.oracleTestID;
                  const result = await keyboardFallback(
                    item,
                    attempt,
                    before,
                    fallback,
                    !!scrolled,
                  );
                  if (result === 'typed') {
                    typedUnverified = true;
                    break;
                  }
                  if ('block' in result) {
                    outcome = result;
                    break;
                  }
                  scrolled ||= Number(result.scrolled);
                  before = result.observation;
                  fillIdentity = result.identity;
                  resolution = result;
                } else resolution = decided;
                if ('scroll' in resolution) {
                  if (keyboardClearedOnStep) {
                    outcome = await marginScrollRefusal();
                    break;
                  }
                  if (withheldDrag) {
                    outcome = failed(
                      item,
                      attempt,
                      `${stayedCovered(item.target.phrase, withheldDrag)}${await coverText(item)}`,
                      before.screen,
                      await shoot(item),
                      undefined,
                      false,
                      'TARGET_NOT_FOUND',
                    );
                    coverDecision(item, before, {
                      predicate: null,
                      scrollOrigin,
                      requestedDirection: scrollDirection,
                      targetCentreChanged: null,
                    });
                    break;
                  }
                  const reactOnly = reactOnlyTarget(item.target, before.screen);
                  // On iOS a target known only through React is never dragged before a presence read places it;
                  // a system dialog in front keeps its own refusal below.
                  const placeFirst =
                    deps.platform === 'ios' && !!reactOnly && before.screen.front !== 'dialog';
                  const declineVisible = before.screen.elements.some(
                    (e) => !e.offscreen && isDeclineLabel(e.label),
                  );
                  // Elsewhere only a visible decline hints at an interruption worth one presence read.
                  // A placed target is read again whenever an ordinary read replaced the presence read.
                  if (
                    !before.platformPresence &&
                    reactOnly &&
                    (placeFirst ? !scrolled : !scrollPresenceRead && declineVisible)
                  ) {
                    scrollPresenceRead = true;
                    const proven = await presenceRecapture(
                      item,
                      Math.min(itemDeadline ?? Infinity, deps.now() + NATIVE_PRESENCE_BUDGET_MS),
                    );
                    if (proven) {
                      before = proven;
                      continue;
                    }
                    if (declineVisible)
                      interruptionWithheld = {
                        item,
                        clause:
                          '; a decline control was visible, but the presence read for it was late or incomplete',
                      };
                    if (placeFirst) {
                      outcome = failed(
                        item,
                        attempt,
                        `"${item.target.phrase}" ${REACT_ONLY_UNSEEN}; the read that would place it was late or incomplete, so nothing was scrolled`,
                        before.screen,
                        await shoot(item),
                        undefined,
                        false,
                        'TARGET_NOT_FOUND',
                      );
                      break;
                    }
                    if (!observationUsable(before.timing, deps.now())) {
                      before = await captureBeforeDispatch();
                      continue;
                    }
                  }
                  // Scrolling would move the interruption, not the target behind it.
                  if (
                    (item.kind === 'press' || item.kind === 'fill') &&
                    targetBehindInterruption(before.screen, item.target)
                  ) {
                    const covered = `"${item.target.phrase}" is mounted behind a presented modal; it was not scrolled`;
                    // A consumed saved first Tap keeps this failure: nothing is dismissed for it.
                    const recovering = consumed
                      ? undefined
                      : await recovery(item, attempt, covered, undefined, 'covered-target');
                    if (recovering === 'accepted') continue items;
                    if (recovering === 'retry') again = true;
                    else
                      outcome =
                        recovering ??
                        failed(
                          item,
                          attempt,
                          covered,
                          before.screen,
                          await shoot(item),
                          undefined,
                          false,
                          'TARGET_NOT_FOUND',
                        );
                    break;
                  }
                  if (
                    scrolled &&
                    (resolution.origin !== 'named-offscreen' ||
                      scrollOrigin !== 'offscreen-resolution' ||
                      scrolled >= SCROLL_ATTEMPTS)
                  ) {
                    outcome = failed(
                      item,
                      attempt,
                      `${scrollError ? `${scrollError}; ` : ''}"${item.target.phrase}" stayed off screen after ${scrolled === 1 ? 'one scroll' : `${scrolled} scrolls`}${await coverText(item)}`,
                      before.screen,
                      await shoot(item),
                      undefined,
                      false,
                      'TARGET_NOT_FOUND',
                    );
                    coverDecision(item, before, {
                      predicate: null,
                      scrollOrigin,
                      requestedDirection: scrollDirection,
                      targetCentreChanged: null,
                    });
                    break;
                  }
                  const view =
                    placeFirst && before.platformPresence
                      ? reactOnlyViewport(reactOnly)
                      : undefined;
                  if (
                    view &&
                    !(
                      view.container &&
                      (view.where === 'below' || view.where === 'above') &&
                      scrollUntilContainer(item.target, before.screen) === view.container
                    )
                  ) {
                    outcome = failed(
                      item,
                      attempt,
                      `"${item.target.phrase}" ${REACT_ONLY_UNSEEN}; ${
                        view.where === 'inside'
                          ? 'it lies inside the visible part of its scroll area and is not exposed there, so scrolling cannot help and nothing was scrolled'
                          : view.where === 'unknown'
                            ? 'its place could not be read, so nothing was scrolled'
                            : 'no scroll area on screen holds it, so nothing was scrolled'
                      }`,
                      before.screen,
                      await shoot(item),
                      undefined,
                      false,
                      'TARGET_NOT_FOUND',
                    );
                    break;
                  }
                  const distance =
                    clearance ??
                    (resolution.element && keyboardClearance(resolution.element, before.screen));
                  let band = view
                    ? bandFor(item, item.target, before.screen)
                    : (within ??
                      (resolution.element && clearanceBand(resolution.element, before.screen)));
                  if (view && (!band || band.width <= 0 || band.height <= 0))
                    band =
                      view.container &&
                      (await proveGround(
                        item,
                        before,
                        view.container,
                        resolution.element,
                        undefined,
                      ));
                  else if (view) groundProofs.set(item.line, { status: 'not-needed' });
                  if (view && (!band || band.width <= 0 || band.height <= 0)) {
                    outcome = failed(
                      item,
                      attempt,
                      `"${item.target.phrase}" ${REACT_ONLY_UNSEEN}; no part of its scroll area is free of what lies in front, so nothing was scrolled`,
                      before.screen,
                      await shoot(item),
                      undefined,
                      false,
                      'TARGET_NOT_FOUND',
                    );
                    break;
                  }
                  clearance = undefined;
                  within = undefined;
                  scrollOrigin ??= 'offscreen-resolution';
                  const direction = view
                    ? view.where === 'below'
                      ? 'down'
                      : 'up'
                    : resolution.scroll;
                  scrollDirection = direction;
                  if (before.screen.front === 'dialog') throw dialogInFront(item.target.phrase);
                  const preScroll = before;
                  const gaps = (screen: Screen) =>
                    (item.kind === 'fill' ? screen.fillGapCount : screen.pressGapCount) ?? 0;
                  const result = await mutate(item, before, 'scroll', (context) =>
                    deps.scroll(direction, context, distance, band, distance !== undefined),
                  );
                  scrolled += 1;
                  // An unnamed press gets one scroll per step, whatever pass sends it.
                  if (unnamedArmed() && hiddenTap) hiddenTap.scrolled = true;
                  scrollNeedsReadback = !result.ok && !result.proven;
                  scrollError = result.ok
                    ? undefined
                    : (result.error ?? 'scroll was not dispatched');
                  const signature = screenSignature(before.screen);
                  before = await settledCapture(item);
                  usable(before, item);
                  const landed = resolution.element
                    ? before.screen.elements.find((e) => sameIdentity(e, resolution.element!))
                    : undefined;
                  if (
                    landed?.semantic?.visibility === 'unknown' ||
                    gaps(before.screen) > gaps(preScroll.screen) ||
                    (before.screen.semanticUnassociatedReact ?? 0) >
                      (preScroll.screen.semanticUnassociatedReact ?? 0)
                  )
                    throw new EvidenceExpired(false);
                  const clearing = scrollOrigin === 'centre-covered' ? clearanceCoverage : null;
                  // A refused clearance drag moved nothing; an inferred iOS overlay goes to the live hit read, a keyboard to its clearance.
                  const androidStillUnderKeyboard = (): boolean => {
                    const target = refusedIdentity;
                    if (
                      deps.platform !== 'android' ||
                      !deps.dismissAndroidKeyboard ||
                      itemKeyboardAttempted ||
                      before.screen.front !== 'app' ||
                      before.screen.keyboardVisible !== true ||
                      !target
                    )
                      return false;
                    const bound = before.screen.elements.filter((e) => sameIdentity(e, target));
                    if (bound.length !== 1 || bound[0].semantic?.visibility === 'unknown')
                      return false;
                    let facts: Readonly<CentreCoverageDiagnostic> | null = null;
                    return (
                      centreCovered(bound[0], before.screen, (value) => (facts = value)) &&
                      insideKeyboard(facts)
                    );
                  };
                  if (
                    !result.ok &&
                    result.mutation === 'none' &&
                    item.kind === 'press' &&
                    ((deps.platform === 'ios' &&
                      (inferredOverlay(clearing) ||
                        (deps.dismissKeyboard &&
                          before.screen.keyboardVisible === true &&
                          insideKeyboard(clearing) &&
                          !itemKeyboardAttempted &&
                          !keyboardAttempted))) ||
                      androidStillUnderKeyboard())
                  ) {
                    scrollNeedsReadback = false;
                    continue;
                  }
                  if (
                    !unnamedArmed() &&
                    (resolution.origin === 'named-offscreen' || (!result.ok && !result.proven)) &&
                    screenSignature(before.screen) === signature
                  ) {
                    const namedCover = await coverText(item);
                    const keyboard = deps.platform === 'android' && insideKeyboard(clearing);
                    outcome = failed(
                      item,
                      attempt,
                      `${scrollError ? `${scrollError}; ` : ''}"${item.target.phrase}" stayed off screen after ${scrolled === 1 ? 'one scroll' : `${scrolled} scrolls`}${keyboard ? '; covered by keyboard' : namedCover}${cutterText(clearing)}${unaskedLiveHit(item.kind, deps.platform, clearing)}`,
                      before.screen,
                      await shoot(item),
                      undefined,
                      false,
                      'TARGET_NOT_FOUND',
                    );
                    if (keyboard && outcome.failure)
                      outcome.failure.suggestion = KEYBOARD_COVER_SUGGESTION;
                    if (clearing)
                      diagnostic(
                        item,
                        before,
                        'decision',
                        'CENTRE_COVERED',
                        undefined,
                        undefined,
                        undefined,
                        {
                          predicate: clearing,
                          scrollOrigin,
                          requestedDirection: scrollDirection,
                          targetCentreChanged: null,
                          // The unchanged screen keeps the pre-scroll observation's cover fact.
                          coverGap: coverGaps.get(item.line) ?? null,
                        },
                      );
                    else
                      coverDecision(item, before, {
                        predicate: null,
                        scrollOrigin,
                        requestedDirection: scrollDirection,
                        targetCentreChanged: null,
                      });
                    break;
                  }
                  scrollNeedsReadback = false;
                  continue;
                }
                ref = resolution.ref;
                element = resolution.element;
              }
              if (
                keyboardBound &&
                (element === undefined ||
                  !sameIdentity(element, keyboardBound.target) ||
                  (scrolled === keyboardBound.scrolled &&
                    frameKey(element) !== keyboardBound.frame))
              ) {
                outcome = failed(
                  item,
                  attempt,
                  [
                    'the step resolved ',
                    ...(element
                      ? [
                          {
                            app: identityText(element),
                            ...(concealsScreen(before.screen) ? { withheld: MASK } : {}),
                          },
                          ` at ${frameKey(element) ?? 'no frame'}`,
                        ]
                      : ['no element']),
                    ', not the target that settled (',
                    {
                      app: identityText(keyboardBound.target),
                      ...(concealsScreen(before.screen) ? { withheld: MASK } : {}),
                    },
                    ` at ${keyboardBound.frame}); it was not dispatched${KEYBOARD_DISMISSED}`,
                  ],
                  before.screen,
                  await shoot(item),
                  ref,
                );
                break;
              }
              const scrollViewTakesIt =
                element !== undefined &&
                firstTouchOf(element) === 'scroll-view' &&
                !onKeyboard(element);
              if (
                item.kind === 'press' &&
                deps.platform === 'ios' &&
                deps.dismissKeyboard &&
                !itemKeyboardAttempted &&
                !keyboardAttempted &&
                // Not `=== 'app'`: words on an app's page can read as a developer menu or launcher in front, and Expo's
                // developer button only floats over the app. The scroll view there still takes the first touch.
                before.screen.front !== 'dialog' &&
                before.screen.keyboardVisible === true &&
                element !== undefined &&
                (selectionPressCandidate(element, before.screen) || scrollViewTakesIt)
              ) {
                if (!(await dismissResolvedTarget(element, scrollViewTakesIt))) {
                  if (firstTouchTaken) outcome = withSuggestion(outcome!, KEYBOARD_CLOSED_FIRST);
                  break;
                }
                continue;
              }
              let strictFillFocus = false;
              let centreDiagnostic: Readonly<CentreCoverageDiagnostic> | null = null;
              const centreIsCovered =
                (item.kind === 'press' || item.kind === 'fill') &&
                element !== undefined &&
                centreCovered(element, before.screen, (facts) => {
                  centreDiagnostic = facts;
                });
              const overlay = centreIsCovered ? inferredOverlay(centreDiagnostic) : undefined;
              const onDockedBar =
                centreIsCovered &&
                element !== undefined &&
                tapsDockedBar(item, element, before.screen);
              // Name the view that takes the target's touch before any tap; never the inferred band cutter.
              const cover =
                (item.kind === 'press' || item.kind === 'fill') && element
                  ? coverOf(item, element, before.screen)
                  : undefined;
              recordCover(item.line, cover);
              if (cover && element) coverTargets.set(item.line, element);
              else coverTargets.delete(item.line);
              if (
                keyboardClearedOnStep &&
                item.kind === 'press' &&
                ((cover && 'owner' in cover) ||
                  (overlay && element && !probeIdentifiable(element, before.screen)))
              ) {
                outcome = await marginScrollRefusal();
                break;
              }
              // List order is not paint order: an inferred overlay alone never refuses an iOS press.
              if (
                item.kind === 'fill' &&
                element &&
                deps.platform === 'ios' &&
                inferredOverlayCoverage(element, before.screen)
              ) {
                if ((await probeOverlay(item, before, element)) !== 'hittable') {
                  outcome = failed(
                    item,
                    attempt,
                    `"${item.target.phrase}" ${INFERRED_FILL_UNAVAILABLE}${await coverText(item)}${cutterText(centreDiagnostic)}`,
                    before.screen,
                    await shoot(item),
                    ref,
                    false,
                    'TARGET_NOT_FOUND',
                  );
                  coverDecision(item, before, {
                    predicate: centreDiagnostic,
                    scrollOrigin,
                    requestedDirection: scrollDirection,
                    targetCentreChanged: centreChanged(element),
                  });
                  break;
                }
                strictFillFocus = true;
              } else if (
                (scrolled || withheldDrag || keyboardClearedOnStep) &&
                overlay &&
                item.kind === 'press' &&
                deps.platform === 'ios'
              )
                liveHit = overlay;
              else if (centreIsCovered && !onDockedBar && element !== undefined) {
                if (
                  (scrolled || withheldDrag) &&
                  deps.platform === 'android' &&
                  item.kind === 'press' &&
                  insideKeyboard(centreDiagnostic)
                ) {
                  const prior = before.screen;
                  const target = element;
                  coverDecision(item, before, {
                    predicate: centreDiagnostic,
                    scrollOrigin,
                    requestedDirection: scrollDirection,
                    targetCentreChanged: centreChanged(element),
                  });
                  // A read cut before it returned says nothing about what is on screen now, so no picture is taken.
                  const refuseKeyboard = async (readCut = false) => {
                    const failure = failed(
                      item,
                      attempt,
                      scrolled
                        ? keyboardAfterScroll(item.target.phrase)
                        : `"${item.target.phrase}" was not pressed; covered by keyboard`,
                      before.screen,
                      readCut ? undefined : await shoot(item),
                      ref,
                      false,
                      'TARGET_NOT_FOUND',
                    );
                    if (failure.failure) {
                      failure.failure.subreason = 'keyboard-covered';
                      failure.failure.suggestion = KEYBOARD_COVER_SUGGESTION;
                    }
                    return failure;
                  };
                  if (
                    itemKeyboardAttempted ||
                    !deps.dismissAndroidKeyboard ||
                    prior.front !== 'app' ||
                    prior.keyboardVisible !== true ||
                    !target.testID?.trim() ||
                    !nativeTypeOf(target)?.trim() ||
                    target.ref.startsWith('react:')
                  ) {
                    outcome = await refuseKeyboard();
                    break;
                  }
                  itemKeyboardAttempted = true;
                  androidClearance = 'spent';
                  const dismissal: { via: 'js' | 'none' } = { via: 'none' };
                  await mutate(item, before, 'dismiss-keyboard', async (context) => {
                    dismissal.via = await deps.dismissAndroidKeyboard!(context, prior);
                    return { ok: true, proven: false };
                  });
                  if (dismissal.via === 'none') {
                    outcome = await refuseKeyboard();
                    break;
                  }
                  const until = Math.min(itemDeadline ?? Infinity, deps.walkDeadlineMs ?? Infinity);
                  if (until - deps.now() <= WAIT_POLL_MS) throw new EvidenceExpired(true);
                  // Android lists the keyboard until its closing ends, which a busy computer stretches.
                  const settled = Math.min(until, deps.now() + HIDE_SETTLE_MS);
                  try {
                    do {
                      await pause(WAIT_POLL_MS);
                      before = await captureOnce(item, false, false, 'resolve', settled);
                    } while (
                      before.screen.front === 'app' &&
                      before.screen.keyboardVisible === true &&
                      settled - deps.now() > WAIT_POLL_MS
                    );
                  } catch (error) {
                    // A read cut by this wait's own limit leaves the keyboard as last seen; an earlier
                    // step or walk deadline stays an expiry.
                    if (!(error instanceof CaptureDeadline) || settled >= until) throw error;
                    outcome = await refuseKeyboard(true);
                    break;
                  }
                  const next = before.screen;
                  // Behind a keyboard still listed the target is not judged.
                  if (next.front === 'app' && next.keyboardVisible === true) {
                    outcome = await refuseKeyboard();
                    break;
                  }
                  const matches = next.elements.filter((candidate) =>
                    sameIdentity(candidate, target),
                  );
                  const match = matches.length === 1 ? matches[0] : undefined;
                  const rect = match && elementFrame(match);
                  if (
                    next.front !== 'app' ||
                    alertPressEffect(prior, next) !== 'unchanged' ||
                    alertPressEffect(next, prior) !== 'unchanged' ||
                    !match ||
                    !rect ||
                    !Object.values(rect).every(Number.isFinite) ||
                    rect.width <= 0 ||
                    rect.height <= 0 ||
                    match.ref.startsWith('react:')
                  )
                    throw new QaDispatchError('ACTION_CONTEXT_CHANGED');
                  if (next.keyboardVisible !== false || next.keyboardFrame) {
                    outcome = await refuseKeyboard();
                    break;
                  }
                  keyboardCleared = 'js';
                  keyboardClearedOnStep = true;
                  if (centreCovered(match, next) || 'owner' in coverOwner(match, next)) {
                    outcome = await marginScrollRefusal();
                    break;
                  }
                  // Optional pixel comparison must not replace the settled read used by this press.
                  pixelBaselineTaken = true;
                  pixelBaseline = undefined;
                  keyboardBound = { target, frame: frameKey(match)!, scrolled };
                  androidClearance = before;
                  initial = undefined;
                  continue;
                }
                // After a scroll, a remaining cover keeps the existing refusal below, with its cover.
                if (keyboardClearedOnStep && !scrolled && !withheldDrag) {
                  outcome = await marginScrollRefusal();
                  break;
                }
                // Still inside the visible keyboard's frame after the one scroll: one keyboard
                // clearance, then the press; never a second scroll.
                const keyboardUp = before.screen.keyboardVisible === true;
                if (
                  (scrolled || withheldDrag) &&
                  item.kind === 'press' &&
                  deps.platform === 'ios' &&
                  deps.dismissKeyboard &&
                  keyboardUp &&
                  insideKeyboard(centreDiagnostic)
                ) {
                  let why = 'the keyboard clearance was already used on this step';
                  if (!itemKeyboardAttempted && !keyboardAttempted) {
                    usable(before, item);
                    // A vanished keyboard cannot count as the later tap's visible effect.
                    pixelBaselineTaken = false;
                    pixelBaseline = undefined;
                    keyboardClearedOnStep = true;
                    if (!(await dismissResolvedTarget(element))) break;
                    if (keyboardCleared !== undefined && before.screen.keyboardVisible === false)
                      continue;
                    why =
                      before.screen.keyboardVisible === false
                        ? 'the keyboard clearance sent nothing'
                        : `the keyboard did not hide after one clearance (keyboard after it: ${before.screen.keyboardVisible === true ? 'visible' : 'unknown'})`;
                  }
                  outcome = failed(
                    item,
                    attempt,
                    `"${item.target.phrase}" was not pressed: its centre lies inside the keyboard's frame after one scroll, and ${why}; no second scroll was sent`,
                    before.screen,
                    await shoot(item),
                    ref,
                  );
                  diagnostic(
                    item,
                    before,
                    'decision',
                    'CENTRE_COVERED',
                    undefined,
                    undefined,
                    undefined,
                    {
                      predicate: centreDiagnostic,
                      scrollOrigin,
                      requestedDirection: scrollDirection,
                      targetCentreChanged: centreChanged(element),
                      coverGap: coverGaps.get(item.line) ?? null,
                    },
                  );
                  break;
                }
                if (scrolled || withheldDrag) {
                  const namedCover = await coverText(item);
                  const keyboard = deps.platform === 'android' && insideKeyboard(centreDiagnostic);
                  outcome = failed(
                    item,
                    attempt,
                    keyboard
                      ? keyboardAfterScroll(item.target.phrase)
                      : `${withheldDrag ? stayedCovered(item.target.phrase, withheldDrag) : `"${item.target.phrase}" ${OFF_SCREEN_AFTER_SCROLL}`}${namedCover}${cutterText(centreDiagnostic)}${unaskedLiveHit(item.kind, deps.platform, centreDiagnostic)}`,
                    before.screen,
                    await shoot(item),
                    ref,
                    false,
                    'TARGET_NOT_FOUND',
                  );
                  if (keyboard && outcome.failure)
                    outcome.failure.suggestion = KEYBOARD_COVER_SUGGESTION;
                  diagnostic(
                    item,
                    before,
                    'decision',
                    'CENTRE_COVERED',
                    undefined,
                    undefined,
                    undefined,
                    {
                      predicate: centreDiagnostic,
                      scrollOrigin,
                      requestedDirection: scrollDirection,
                      targetCentreChanged: centreChanged(element),
                      coverGap: coverGaps.get(item.line) ?? null,
                    },
                  );
                  break;
                }
                // Clear the keyboard once: a drag cannot move a target covered only by its drag margin.
                const unusedClearance = !itemKeyboardAttempted && !keyboardAttempted;
                if (
                  item.kind === 'press' &&
                  deps.platform === 'ios' &&
                  deps.dismissKeyboard &&
                  cover !== undefined &&
                  'gap' in cover &&
                  inKeyboardMarginOnly(element, before.screen)
                ) {
                  if (unusedClearance && !keyboardMarginPresenceRead) {
                    keyboardMarginPresenceRead = true;
                    const proven = await proveCover(
                      item,
                      Math.min(itemDeadline ?? Infinity, deps.now() + NATIVE_PRESENCE_BUDGET_MS),
                    );
                    // A recapture that yields nothing may have swallowed a veto (an app restart, a
                    // development error); a fresh ordinary capture raises it before any clearance.
                    before = proven ?? (await captureBeforeDispatch());
                    initial = undefined;
                    continue;
                  }
                  let why = 'the keyboard clearance was already used on this step';
                  if (unusedClearance) {
                    usable(before, item);
                    // A vanished keyboard cannot count as the later tap's visible effect.
                    pixelBaselineTaken = false;
                    pixelBaseline = undefined;
                    keyboardClearedOnStep = true;
                    if (!(await dismissResolvedTarget(element))) break;
                    if (keyboardCleared !== undefined && before.screen.keyboardVisible === false)
                      continue;
                    why =
                      before.screen.keyboardVisible === false
                        ? 'the keyboard clearance sent nothing'
                        : `the keyboard did not hide after one clearance (keyboard after it: ${before.screen.keyboardVisible === true ? 'visible' : 'unknown'})`;
                  }
                  outcome = failed(
                    item,
                    attempt,
                    `"${item.target.phrase}" was not pressed: its centre lies within ${KEYBOARD_EDGE_INSET} pt above the keyboard, and ${why}; nothing was scrolled`,
                    before.screen,
                    await shoot(item),
                    ref,
                  );
                  diagnostic(
                    item,
                    before,
                    'decision',
                    'CENTRE_COVERED',
                    undefined,
                    undefined,
                    undefined,
                    {
                      predicate: centreDiagnostic,
                      scrollOrigin,
                      requestedDirection: scrollDirection,
                      targetCentreChanged: centreChanged(element),
                      coverGap: coverGaps.get(item.line) ?? null,
                    },
                  );
                  break;
                }
                refusedIdentity = element;
                clearanceCoverage = centreDiagnostic;
                occluded = clearanceScroll(element, before.screen);
                scrollOrigin = 'centre-covered';
                clearance = keyboardClearance(element, before.screen);
                within = clearanceBand(element, before.screen);
                continue;
              }
              // A field may hold the text already, which needs no tap: its Fill looks, and refuses otherwise.
              const looksFirst = item.kind === 'fill' && element && isNativeInput(element);
              const mayLook = lookedAfter !== scrolled;
              const found = raised?.after === scrolled ? raised.cover : undefined;
              const over =
                (item.kind === 'press' || item.kind === 'fill') && element && !unnamedArmed()
                  ? await raisedOver(item, before, element, mayLook, found)
                  : undefined;
              // A reading of every view gives the views other refs, so that Fill finds its field again before it looks.
              const renumbered = over && looksFirst && mayLook && before.id !== latestObservation;
              raised = over && over !== 'looked' ? { after: scrolled, cover: over } : undefined;
              if (over === 'looked' || renumbered) {
                lookedAfter = scrolled;
                before = await captureBeforeDispatch();
                continue;
              }
              if (over) lookedAfter = undefined;
              // The runner's own strict tap may pick any point it calls hittable, so the tap of this Fill names one.
              const layout =
                namedHold(over) && looksFirst && strictFillFocus && deps.coverReads
                  ? await layoutRead(deps.coverReads)
                  : undefined;
              const openAt = layout && element && openPoint(element, before.screen, layout);
              const privateValue = item.kind === 'fill' && secretFill(item, element);
              if (item.kind === 'fill' && element && isPrivateInput(element)) {
                privacy.concealFallback(
                  fillText(item),
                  {
                    secure: element.secure,
                    protectedValue: !(
                      shownTestPii(item, element, privateValue) ||
                      (item.input === undefined &&
                        privateInputCause(element) === 'label-may-be-value')
                    ),
                  },
                  element.testID ?? element.label,
                );
                recordMediaLatch(privacy, sequence, deps, line);
                if (item.input === undefined && !privateFills.includes(item.line))
                  privateFills.push(item.line);
              }
              if (item.kind === 'fill') currentInputs()?.expectEcho(element?.testID, item.input);
              if (
                (item.kind === 'scroll' || item.kind === 'back') &&
                before.screen.front === 'dialog'
              )
                throw dialogInFront();
              if (item.kind === 'press' && !pixelBaselineTaken && !over) {
                // Its read would follow the proof, and identity cannot tell unnamed buttons apart.
                const target = element && !unnamedArmed() && pixelTarget(before.screen, element);
                if (target) {
                  const shot = await pixelShot(item, target, true);
                  // The handle can leave between the picture and either read around it.
                  const handles = [before.screen, shot.observation?.screen].flatMap((screen) =>
                    screen ? textHandleFrames(screen) : [],
                  );
                  if (!shot.stable)
                    throw (pixelMoved = new QaDispatchError(
                      'TARGET_MOVED_BEFORE_DISPATCH',
                      shot.check,
                    ));
                  if (shot.observation) {
                    before = shot.observation;
                    element = pixelTarget(before.screen, target.target)!.target;
                    ref = element.ref;
                  }
                  if (shot.crop) pixelBaseline = { target, crop: shot.crop, handles };
                }
                pixelBaselineTaken = true;
              }
              selectionTarget =
                item.kind === 'press' &&
                deps.platform === 'ios' &&
                element &&
                selectionPressCandidate(element, before.screen)
                  ? element
                  : undefined;
              if (selectionTarget) {
                selectionDeadline = observationDeadline(before.timing);
                selectionStartedAt = deps.now();
              }
              if (item.kind === 'scroll') {
                plainBand = plainScrollBand(
                  before.screen,
                  verticalScroll(item.direction),
                  deps.platform,
                  // An installed release build has no React view that a later read could prove a cover.
                  deps.releaseApp ? { hosts: [], complete: true } : undefined,
                );
                if (plainBand.unproven && !scrollPresenceRead) {
                  const proven = await presenceRecapture(item);
                  if (proven) {
                    plainBand = plainScrollBand(
                      proven.screen,
                      verticalScroll(item.direction),
                      deps.platform,
                    );
                    before = proven;
                    if (before.screen.front === 'dialog') throw dialogInFront();
                  } else {
                    // An incomplete iOS reply also clears the window size and keyboard edge the
                    // drag is built from. Only another read restores them.
                    scrollPresenceRead = true;
                    before = await captureBeforeDispatch();
                    continue;
                  }
                } else if (plainBand.unproven && deps.coverReads) {
                  // The last chance to prove the cover before the drag presses it. Asked beside the
                  // reading, never in it: a layout that fails there takes React's other facts with
                  // it, and their return after the drag would read as a changed screen.
                  const layout = await layoutRead(deps.coverReads);
                  plainBand = plainScrollBand(
                    before.screen,
                    verticalScroll(item.direction),
                    deps.platform,
                    layout,
                  );
                }
                const {
                  container: _container,
                  distance: _distance,
                  unproven: _unproven,
                  ...receipt
                } = plainBand;
                scrollBands.set(item.line, receipt);
                // A drag that starts and ends on one button of the app's own alert can press it. A still
                // area holding a button is refused whole; one without, such as the message, has none.
                if (
                  deps.platform === 'android' &&
                  plainBand.container &&
                  appAlertProven(before.screen) &&
                  areaAtAlert(plainBand.container, before.screen) === 'still' &&
                  holdsControl(plainBand.container, before.screen)
                ) {
                  endedAtAlert = true;
                  outcome = failed(
                    item,
                    attempt,
                    APP_ALERT_SEEN,
                    before.screen,
                    await shoot(item),
                    undefined,
                    false,
                    undefined,
                    undefined,
                    false,
                    false,
                    { openAlert: true },
                  );
                  break;
                }
                if (plainBand.status === 'unreachable') {
                  outcome = withCause(
                    failed(
                      item,
                      attempt,
                      'SCROLL_CONTAINER_UNREACHABLE: the scroll view on screen is covered by a fixed element, so a drag cannot reach it',
                      before.screen,
                      await shoot(item),
                    ),
                    'scroll_container_unreachable',
                  );
                  if (outcome.failure)
                    outcome.failure.suggestion =
                      'the scroll view is hidden behind a fixed element at this text size or state; use `Scroll down until <target>` so the walk reports the covering element, or remove the step';
                  break;
                }
              }
              alertAction = undefined;
              if (item.kind === 'press' && deps.platform === 'ios' && element)
                alertAction = soleAlertAction(element, before.screen) ? element : undefined;
              if (
                item.kind === 'press' &&
                item.double &&
                deps.platform === 'ios' &&
                element &&
                inAppAlert(element, before.screen)
              ) {
                outcome = {
                  ...failed(
                    item,
                    attempt,
                    `${DOUBLE_TAP_UNSUPPORTED}: ${DOUBLE_TAP_APP_ALERT_REFUSAL}`,
                    before.screen,
                    await shoot(item),
                    ref,
                  ),
                  refusal: refuseItem(item, {
                    code: DOUBLE_TAP_UNSUPPORTED,
                    message: DOUBLE_TAP_APP_ALERT_REFUSAL,
                    remedy: 'double-alert',
                  }),
                };
                break;
              }
              if (item.kind === 'press' && item.double && prompt) {
                outcome = {
                  ...failed(
                    item,
                    attempt,
                    `${DOUBLE_TAP_UNSUPPORTED}: ${DOUBLE_TAP_SYSTEM_PROMPT_REFUSAL}`,
                    before.screen,
                    await shoot(item),
                    ref,
                  ),
                  refusal: refuseItem(item, {
                    code: DOUBLE_TAP_UNSUPPORTED,
                    message: DOUBLE_TAP_SYSTEM_PROMPT_REFUSAL,
                    remedy: 'double-prompt',
                  }),
                };
                break;
              }
              if (item.kind === 'dialog' && deps.platform === 'ios') {
                const answer = appAlertAnswer(before.screen);
                if (answer && 'refuse' in answer) {
                  outcome = appAlertUnanswered(
                    item,
                    attempt,
                    before.screen,
                    answer,
                    await shoot(item),
                  );
                  break;
                }
                if (answer) {
                  alertAction = answer.action;
                  ref = answer.action.ref;
                }
              }
              if (item.kind === 'press' && consumedBy(item))
                ({ element, ref } = await storedDispatchTarget(item, before, element));
              if (item.kind === 'press' && !listedTestID(policy, item, element)) {
                outcome = withSuggestion(
                  failed(
                    item,
                    attempt,
                    TARGET_NOT_TEST_ID.reason,
                    before.screen,
                    await shoot(item),
                  ),
                  TARGET_NOT_TEST_ID.suggestion,
                );
                break;
              }
              const backControl =
                navigating && item.kind === 'back' && deps.platform === 'ios'
                  ? iosBackControl(before.screen)
                  : undefined;
              if (navigating && item.kind === 'back' && deps.platform === 'ios' && !backControl) {
                outcome = withSuggestion(
                  failed(item, attempt, NO_BACK_CONTROL.reason, before.screen, await shoot(item)),
                  NO_BACK_CONTROL.suggestion,
                );
                break;
              }
              // Only the runner can tell what takes the touch on a docked bar, so a press there is live-hit-strict too.
              const strictFor = onDockedBar ? centreDiagnostic : liveHit;
              const strict = onDockedBar
                ? { keepKeyboard: true as const }
                : { requireLiveHit: true as const };
              // With anything else in front, no raised cover is looked for on the bar and the first touch is not judged.
              const inFront = onDockedBar && before.screen.front !== 'app' && before.screen.front;
              const unsent: ActResult | undefined = inFront
                ? { ...RAISED_OVER, error: `${SETTLE_ENDED_BY[inFront]} was in front of the app` }
                : over && !looksFirst
                  ? RAISED_OVER
                  : undefined;
              const send: typeof mutate = unsent ? async () => unsent : mutate;
              act = await send(
                item,
                before,
                backControl ? 'press' : item.kind,
                async (context) => {
                  if (backControl)
                    return deps.press(backControl.ref, context, { requireLiveHit: true });
                  if (item.kind === 'dialog' && alertAction)
                    return deps.press(alertAction.ref, context, { requireLiveHit: true });
                  if (item.kind === 'press') {
                    pressBase = before.screen;
                    pressSelector =
                      exactSelector(item.target) ??
                      (element ? elementSelector(element) : undefined);
                    pressDispatch = pressRecord(before.screen, element);
                    if (prompt) return deps.dialog({ button: prompt.label }, context);
                    const gesture = item.double ? { doubleTap: true as const } : {};
                    if (androidClearance) {
                      if (androidClearance !== before)
                        throw new QaDispatchError('ACTION_CONTEXT_CHANGED');
                      return deps.press(ref!, context, {
                        deferKeyboardDismissal: true,
                        requireExactAndroid: true,
                        ...gesture,
                      });
                    }
                    if (navigating)
                      return deps.press(ref!, context, {
                        ...strict,
                        ...(deps.platform === 'ios' && deps.dismissKeyboard
                          ? { deferKeyboardDismissal: true as const }
                          : {}),
                      });
                    return strictFor || alertAction
                      ? deps.press(ref!, context, { ...strict, ...gesture })
                      : item.target.quoted !== undefined &&
                          deps.platform === 'ios' &&
                          deps.dismissKeyboard
                        ? deps.press(ref!, context, { deferKeyboardDismissal: true, ...gesture })
                        : item.double
                          ? deps.press(ref!, context, gesture)
                          : deps.press(ref!, context);
                  }
                  return item.kind === 'fill'
                    ? deps.fill(
                        ref!,
                        fillText(item),
                        context,
                        secretFill(item),
                        () => promoteFill(item, element?.testID),
                        item.alwaysRetype,
                        fillOptions(
                          strictFillFocus,
                          element && !element.testID && !element.label
                            ? element.placeholder
                            : undefined,
                          over && UNDER_RAISED,
                          openAt,
                        ),
                      )
                    : item.kind === 'scroll'
                      ? deps.scroll(
                          item.direction,
                          context,
                          plainBand?.distance,
                          plainBand?.container ? plainBand.band : undefined,
                        )
                      : item.kind === 'back'
                        ? deps.back(context)
                        : deps.dialog(item.action, context);
                },
                Infinity,
                'step',
                item.kind === 'fill'
                  ? () =>
                      privacy.didTypeInto(
                        fillText(item),
                        element,
                        element && focusIdentityOf(before.screen, element),
                      )
                  : () => {
                      actionSent = true;
                    },
              );
              // Only the runner's whole proof passes a Tap on a system prompt. It ends here otherwise, so neither a
              // changed screen nor the next line's marker can pass it later.
              if (prompt && !(act.ok && act.proven && act.dialog)) {
                const reason =
                  act.error ?? 'DIALOG_TAP_UNPROVEN: the named button was not proven tapped';
                if (
                  promptPress &&
                  promptPress.refusal === undefined &&
                  act.mutation === 'none' &&
                  PROMPT_REREAD.test(reason)
                ) {
                  promptPress.refusal = reason;
                  before = await captureBeforeDispatch();
                  usable(before, item);
                  initial = undefined;
                  continue;
                }
                outcome = failed(
                  item,
                  attempt,
                  act.mutation === 'none' ? reason : `${reason}; not retrying`,
                  before.screen,
                  await shoot(item),
                  ref,
                );
                break;
              }
              if (item.kind === 'press') {
                pressAct = act;
                pressNeedsReadback =
                  !!selectionTarget || (!!element && insideAlert(element) && !act.proven);
              }
              if (
                item.kind === 'press' &&
                hiddenTap?.element &&
                (refusedIdentity || unnamedArmed())
              ) {
                hiddenTap.act = act;
                // A refusal before dispatch keeps the existing once-only retries; an executed press ends them.
                if (act.executed !== false && act.mutation !== 'none')
                  hiddenTap.element = undefined;
                // After the step's one scroll an unnamed press refused by the runner ends the step.
                else if (hiddenTap.id === undefined && hiddenTap.scrolled) {
                  hiddenTap.unbound = true;
                  outcome = failed(
                    item,
                    attempt,
                    act.error ?? 'the runner refused the press',
                    before.screen,
                    await shoot(item),
                    ref,
                  );
                  break;
                }
              }
              // A double tap counts only on the runner's read-back of both taps: a changed screen
              // cannot stand in for it, since one tap on a guarded control looks the same as two.
              // The gap is QaReN's, so the line refuses rather than failing the app. Other refusals
              // before any tap keep their own handling below.
              const refused =
                item.kind === 'press' && item.double ? doubleTapRefusal(act) : undefined;
              if (
                item.kind === 'press' &&
                item.double &&
                act.taps !== 2 &&
                (refused || pressDisposition(act) !== 'none')
              ) {
                const code = refused?.code ?? DOUBLE_TAP_UNCONFIRMED;
                const message = refused?.message ?? DOUBLE_TAP_UNCONFIRMED_REASON;
                outcome = {
                  ...failed(
                    item,
                    attempt,
                    `${code}: ${message}`,
                    before.screen,
                    await shoot(item),
                    ref,
                  ),
                  refusal: refuseItem(item, { code, message }),
                };
                break;
              }
              if (item.kind === 'fill') fillMethod = act.method ?? 'keyboard';
              if (
                strictFillFocus &&
                !act.ok &&
                act.mutation === 'none' &&
                /^(LIVE_HIT_UNPROVEN|RN_FAST_RUNNER_STALE|FOCUS_TARGET_OCCLUDED):/.test(
                  act.error ?? '',
                )
              ) {
                outcome = failed(
                  item,
                  attempt,
                  `${act.error ?? 'LIVE_HIT_UNPROVEN'}${await coverText(item)}${cutterText(centreDiagnostic)}; no focus or typing was performed`,
                  before.screen,
                  await shoot(item),
                  ref,
                  false,
                  'TARGET_NOT_FOUND',
                );
                coverDecision(item, before, {
                  predicate: centreDiagnostic,
                  scrollOrigin,
                  requestedDirection: scrollDirection,
                  targetCentreChanged: centreChanged(element),
                });
                break;
              }
              // Not hittable, unavailable, ambiguous, expired or moved: the inferred overlay refuses. A press on a docked
              // bar ends here whatever refused it: a scroll moves only the page behind the bar, and closing the keyboard
              // takes the bar away.
              if (
                strictFor &&
                (onDockedBar || !over) &&
                item.kind === 'press' &&
                !act.ok &&
                act.mutation === 'none'
              ) {
                const refused = `the live hit read refused the press (${liveHitRefusal(act.error)})`;
                outcome = failed(
                  item,
                  attempt,
                  onDockedBar
                    ? `"${item.target.phrase}" on the app's bar above the keyboard was not pressed: ${unsent ? act.error : refused}${await coverText(item)}; the keyboard was left open and no tap was performed`
                    : `${scrollError ? `${scrollError}; ` : ''}${withheldDrag ? stayedCovered(item.target.phrase, withheldDrag) : `"${item.target.phrase}" ${keyboardClearedOnStep && !scrolled ? 'stayed covered after keyboard clearance' : OFF_SCREEN_AFTER_SCROLL}`}${await coverText(item)}${cutterText(strictFor)}; ${refused}; no tap was performed`,
                  before.screen,
                  await shoot(item),
                  ref,
                  false,
                  'TARGET_NOT_FOUND',
                );
                diagnostic(
                  item,
                  before,
                  'decision',
                  'CENTRE_COVERED',
                  undefined,
                  undefined,
                  undefined,
                  {
                    predicate: strictFor,
                    scrollOrigin,
                    requestedDirection: scrollDirection,
                    targetCentreChanged: centreChanged(element),
                    coverGap: coverGaps.get(item.line) ?? null,
                  },
                );
                break;
              }
              if (
                navigating &&
                !act.ok &&
                act.mutation === 'none' &&
                act.error?.includes('LIVE_HIT_UNPROVEN')
              ) {
                const aimed = item.kind === 'press' ? `"${item.target.phrase}"` : 'the back button';
                outcome = failed(
                  item,
                  attempt,
                  `the live hit read did not prove ${aimed} hittable (${liveHitRefusal(act.error)}); no tap was performed`,
                  before.screen,
                  await shoot(item),
                  ref,
                );
                break;
              }
              if (!act.ok && act.ambiguous) {
                outcome = failed(
                  item,
                  attempt,
                  act.error ?? 'TARGET_AMBIGUOUS',
                  before.screen,
                  undefined,
                  ref,
                  false,
                  'TARGET_AMBIGUOUS',
                );
                break;
              }
              // A consumed saved first Tap whose one authorized Tap the runner refused unsent ends on that refusal:
              // no clearance, scroll or second Tap follows, and no later screen change makes it a pass.
              if (
                item.kind === 'press' &&
                consumedBy(item)?.pressAuthorized &&
                !act.ok &&
                (act.executed === false || act.mutation === 'none')
              ) {
                outcome = failed(
                  item,
                  attempt,
                  `${act.error ?? 'the runner refused the Tap'}; the saved step's one Tap was refused before it was sent, so it was not tried again`,
                  before.screen,
                  await shoot(item),
                  ref,
                );
                break;
              }
              // Interim rule: refused before any clearance, fallback, retry or recovery can send it again.
              if (
                item.kind === 'fill' &&
                fillRetryRefused({
                  kind: item.kind,
                  platform: deps.platform,
                  mutation: act.mutation,
                  bindingLost: act.bindingLost,
                  code: act.ok ? undefined : /^([A-Z_]+):/.exec(act.error ?? '')?.[1],
                })
              ) {
                outcome = movedFillRefused(item, attempt, act, before.screen, element, ref);
                break;
              }
              if (
                item.kind === 'press' &&
                item.target.quoted !== undefined &&
                deps.platform === 'ios' &&
                deps.dismissKeyboard &&
                !pressMayHaveActed &&
                !liveHit &&
                element !== undefined &&
                !act.ok &&
                act.mutation === 'none' &&
                act.error?.startsWith('KEYBOARD_DISMISS_FAILED:')
              ) {
                if (itemKeyboardAttempted) {
                  outcome = failed(
                    item,
                    attempt,
                    `${act.error}; the keyboard covers the target and could not be hidden`,
                    before.screen,
                    await shoot(item),
                    ref,
                  );
                  break;
                }
                itemKeyboardAttempted = true;
                // A vanished keyboard cannot count as the later tap's visible effect.
                pixelBaselineTaken = false;
                pixelBaseline = undefined;
                if (!(await dismissResolvedTarget(element))) break;
                continue;
              }
              if (
                !act.ok &&
                act.mutation === 'none' &&
                act.error?.startsWith('OUTSIDE_APP_WINDOW:')
              ) {
                outcome = failed(
                  item,
                  attempt,
                  `${act.error}; a system dialog button is tapped only by a dialog step`,
                  before.screen,
                  await shoot(item),
                  ref,
                );
                break;
              }
              if (
                (item.kind === 'fill' || (item.kind === 'press' && !pressMayHaveActed)) &&
                element !== undefined &&
                !act.ok &&
                act.mutation === 'none' &&
                act.error?.startsWith('FOCUS_TARGET_OCCLUDED:')
              ) {
                // The read the Tap was sent on may predate the cover, so a fresh one places any scroll.
                if (item.kind === 'press' && deps.platform === 'android') {
                  const first = tapOcclusion === undefined;
                  const occlusion: TapOcclusion = { refusal: act.error, cover: act.cover };
                  tapOcclusion = occlusion;
                  before = await captureBeforeDispatch();
                  usable(before, item);
                  if (first && before.screen.front !== 'app') continue;
                  const owner = act.cover && tapCoverOf(act.cover, before.screen, element);
                  occlusion.owner = owner;
                  const target = element;
                  const shown = before.screen.elements.filter((e) => sameIdentity(e, target));
                  // Android can drop a covered target from the read, which leaves the frame the Tap was sent at.
                  const covering =
                    owner && stillCovers(owner, shown[0] ?? target) ? owner : undefined;
                  const frame = covering && elementFrame(covering);
                  recordCover(item.line, frame && { owner: covering, frame });
                  // Without its own scroll area a covered target cannot be moved out from under the cover.
                  const fixed = !shown.some((e) => ancestorsOf(e).some(isScrollContainer));
                  if (
                    !keyboardClearedOnStep &&
                    (scrolled || !shown.length || (covering && fixed))
                  ) {
                    outcome = failed(
                      item,
                      attempt,
                      [
                        ...occlusionReason(occlusion),
                        scrolled
                          ? `; "${item.target.phrase}" stayed ${act.cover ? 'covered' : 'off screen'} after one scroll`
                          : '; nothing was scrolled',
                      ],
                      before.screen,
                      await shoot(item),
                      ref,
                      false,
                      'TARGET_NOT_FOUND',
                    );
                    coverDecision(item, before, {
                      predicate: null,
                      scrollOrigin,
                      requestedDirection: scrollDirection,
                      targetCentreChanged: centreChanged(element),
                    });
                    break;
                  }
                  if (shown.length === 1) element = shown[0];
                }
                if (keyboardClearedOnStep) {
                  outcome = await marginScrollRefusal();
                  break;
                }
                const unnamed = over && !namedHold(over);
                if (unnamed || scrolled || withheldDrag) {
                  const after = unnamed
                    ? 'no scroll was attempted for this view'
                    : withheldDrag
                      ? stayedCovered(item.target.phrase, withheldDrag)
                      : `"${item.target.phrase}" stayed off screen after one scroll`;
                  outcome = failed(
                    item,
                    attempt,
                    `${act.error}; ${after}${await coverText(item)}`,
                    before.screen,
                    await shoot(item),
                    ref,
                    false,
                    'TARGET_NOT_FOUND',
                  );
                  coverDecision(item, before, {
                    predicate: null,
                    scrollOrigin,
                    requestedDirection: scrollDirection,
                    targetCentreChanged: centreChanged(element),
                  });
                  break;
                }
                refusedIdentity = element;
                let clearing: Awaited<ReturnType<typeof clearanceAfterProof>> | undefined;
                if (deps.platform === 'ios' && (over || before.screen.keyboardVisible === false)) {
                  const proven = await proveCover(
                    item,
                    Math.min(itemDeadline ?? Infinity, deps.now() + NATIVE_PRESENCE_BUDGET_MS),
                  );
                  if (proven) {
                    before = proven;
                    const target = element;
                    const matches = before.screen.elements.filter((e) => sameIdentity(e, target));
                    if (matches.length === 1) element = matches[0];
                    else clearing = 'no-scroll-area';
                  }
                  clearing ??= await clearanceAfterProof(item, element, before);
                  if (typeof clearing === 'string') {
                    withheldDrag = clearing;
                    before = await settledCapture(item);
                    usable(before, item);
                    continue;
                  }
                }
                occluded =
                  typeof clearing === 'object'
                    ? clearing.direction
                    : clearanceScroll(element, before.screen);
                within =
                  typeof clearing === 'object'
                    ? clearing.band
                    : clearanceBand(element, before.screen);
                scrollOrigin = 'native-occlusion';
                continue;
              }
              if (
                item.kind === 'fill' &&
                item.target.quoted !== undefined &&
                !item.target.exact &&
                element !== undefined &&
                !isNativeInput(element) &&
                !act.ok &&
                act.mutation === 'none' &&
                act.error?.startsWith('NO_TEXT_INPUT_TARGET:') &&
                deps.typeFocused &&
                !fellBack
              ) {
                fellBack = true;
                const targetID = element?.testID;
                const identity = focusIdentityOf(before.screen, element);
                if (
                  !targetID ||
                  !identity ||
                  before.screen.elements.filter((e) => e.testID === targetID).length !== 1
                ) {
                  outcome = failed(item, attempt, act.error, before.screen, undefined);
                  break;
                }
                before = await captureBeforeDispatch();
                const binding = bindFillIdentity(item, before.screen, identity);
                const fallback = binding?.kind === 'fallback' ? binding.fallback : undefined;
                if (!fallback) {
                  outcome = failed(
                    item,
                    attempt,
                    `${act.error}; no unique eligible keyboard fallback target after the strict refusal; nothing was typed`,
                    before.screen,
                    undefined,
                    undefined,
                    false,
                    'TARGET_NOT_FOUND',
                  );
                  break;
                }
                fillIdentity = fallback.oracleTestID;
                const result = await keyboardFallback(
                  item,
                  attempt,
                  before,
                  fallback,
                  !!scrolled || !!withheldDrag,
                  withheldDrag && stayedCovered(item.target.phrase, withheldDrag),
                  () => coverText(item),
                );
                if (result === 'typed') {
                  typedUnverified = true;
                  break;
                }
                if ('block' in result) {
                  outcome = result;
                  break;
                }
                // A withheld drag sent nothing, so the fallback's clearance flag is no scroll.
                if (!withheldDrag) scrolled ||= Number(result.scrolled);
                before = result.observation;
                fillIdentity = result.identity;
                continue;
              }
              break;
            } catch (error) {
              if (isAbort(error)) throw error;
              if (error instanceof EvidenceExpired && scrollNeedsReadback)
                throw new QaDispatchError('ACTION_OUTCOME_UNCERTAIN', 'scroll-unverified');
              // A consumed saved first Tap decides on the read it held; expired evidence ends it.
              if (
                consumed ||
                androidClearance ||
                pressMayHaveActed ||
                !(error instanceof EvidenceExpired) ||
                freshness-- <= 0
              )
                throw error;
              metric('refresh', before);
              before = await captureBeforeDispatch();
              initial = undefined;
            }
          }
          if (outcome || typedUnverified || again) break;
          if (leftToRestart(item) && pressDisposition(act!) !== 'none') {
            passToRestart(item, attempt);
            break;
          }
          if (item.kind === 'press') pressReadbackStarted = true;
          const readback = () =>
            captureOnce(item, false, false, before.platformPresence ? 'provenance' : 'resolve');
          let after: Observation;
          let selectionProven = false;
          let selectionExited = false;
          if (selectionTarget && !(!act!.ok && act!.mutation === 'none')) {
            const targetPresent = (screen: Screen): boolean =>
              screen.elements.some((candidate) => sameIdentity(candidate, selectionTarget!));
            // After a clean dispatch a testID binds its one native control whatever its positional ref;
            // React-only leftovers are not that control. An unclean press keeps the strict same-ref rule.
            const clean = act!.ok && !act!.error;
            const boundTarget = (screen: Screen): Element | undefined => {
              const matches = screen.elements.filter(
                (candidate) =>
                  sameIdentity(candidate, selectionTarget!) &&
                  !(clean && candidate.ref.startsWith('react:')),
              );
              return matches.length === 1 &&
                (matches[0].ref === selectionTarget!.ref ||
                  (clean && selectionTarget!.testID !== undefined))
                ? matches[0]
                : undefined;
            };
            let observed: Observation | undefined;
            let current: Element | undefined;
            let captures: 1 | 2 = 1;
            const evidence = (): PressEvidence => ({
              subreason: current ? 'selection_unverified' : 'target_identity_unavailable',
              heldPress: 'not_tried_unsafe',
              outsideTargetChange:
                observed !== undefined &&
                outsideTargetChange(before.screen, observed.screen, selectionTarget!, current),
              captures,
            });
            const refusePress = (code: string, message: string): WalkOutcome => {
              const pressEvidence = evidence();
              deps.pressReadback?.(pressEvidence);
              emit({
                ...base(item, attempt),
                outcome: 'fail',
                reason: message,
              });
              return {
                block: { key: block.slug, outcome: 'fail', source: 'discovered' },
                rows,
                ...(privateFills.length ? { privateFills } : {}),
                ...(recoveries ? { recoveries } : {}),
                failure: { step: item.line, seen: message },
                refusal: refuseItem(item, { code, message }),
                pressEvidence,
              };
            };
            try {
              deps.pressReadback?.(evidence());
              observed = await withDeadline(
                performance.now() + Math.max(0, selectionDeadline - deps.now()),
                new EvidenceExpired(true),
                readback,
              );
              usable(observed, item, selectionDeadline);
              current = boundTarget(observed.screen);
              if (!act!.proven && targetPresent(observed.screen) && current?.selected !== true) {
                deps.pressReadback?.(evidence());
                observed = await withDeadline(
                  performance.now() + Math.max(0, selectionDeadline - deps.now()),
                  new EvidenceExpired(true),
                  () => {
                    captures = 2;
                    deps.pressReadback?.(evidence());
                    return readback();
                  },
                );
                usable(observed, item, selectionDeadline);
                current = boundTarget(observed.screen);
              }
            } catch (error) {
              if (isAbort(error)) throw error;
              if (error instanceof NativeCaptureError)
                return refusePress(error.code, new NativeCaptureError().message);
              if (error instanceof NativeSnapshotIncomplete) {
                const safe = new NativeSnapshotIncomplete(error.nodes, error.causes).withReads(
                  error.reads,
                  error.elapsedMs,
                );
                return refusePress(safe.code, safe.message);
              }
              if (error instanceof PrivateInputCaptureError)
                return refusePress(error.code, new PrivateInputCaptureError().message);
              if (error instanceof ResolutionError) return refusePress(error.code, error.message);
              if (error instanceof EvidenceExpired)
                return refusePress(
                  error.itemExpired ? 'ITEM_DEADLINE_EXCEEDED' : 'EVIDENCE_EXPIRED',
                  error.message,
                );
              if (error instanceof QaDispatchError) return refusePress(error.code, error.message);
              throw error;
            }
            selectionExited = !targetPresent(observed.screen);
            if (!selectionExited && !act!.proven && current?.selected !== true) {
              return refusePress(
                'PRESS_NOT_REGISTERED',
                `${evidence().outsideTargetChange ? PRESS_OUTSIDE_CHANGE_REASON : PRESS_NOT_REGISTERED_REASON} ${selectionPressGuidance(captures, observed.timing.completedAt - selectionStartedAt, current !== undefined)}`,
              );
            }
            deps.pressReadback?.(undefined);
            after = observed;
            selectionProven = current?.selected === true;
          } else {
            pressOutcomeRead = item.kind === 'press' && !selectionTarget && pressMayHaveActed;
            try {
              after = await readback();
            } finally {
              pressOutcomeRead = false;
            }
            usable(after, item);
            if (
              item.kind === 'press' &&
              !selectionTarget &&
              pressMayHaveActed &&
              !act!.proven &&
              after.screen.front === 'dialog' &&
              !pressChangedScreen(before.screen, after.screen)
            ) {
              metric('readback', after);
              const result = await observeLatePress(
                item,
                attempt,
                before,
                element,
                maxAttempts,
                after,
              );
              if (result === 'pass') continue items;
              if (!('lateInterruption' in result)) return result;
              after = result.lateInterruption;
            }
          }
          // A capture delta cannot stand in for bound selection on these controls.
          let changed =
            selectionTarget && !selectionExited && !(!act!.ok && act!.mutation === 'none')
              ? selectionProven
              : item.kind === 'press'
                ? pressChangedScreen(before.screen, after.screen)
                : screenSignature(after.screen) !== screenSignature(before.screen);
          const afterTarget = element && after.screen.elements.find((e) => e.ref === element!.ref);
          // shortcut: single-choice and multi-select are indistinguishable from capture evidence; revisit if a role fact lands
          const staysSelected =
            item.kind === 'press' &&
            act!.ok &&
            !act!.error &&
            element?.selected === true &&
            afterTarget?.selected === true;
          let alreadySelected = !changed && staysSelected;
          if (
            !alreadySelected &&
            !changed &&
            item.kind === 'press' &&
            act!.proven === false &&
            pixelBaseline &&
            element
          ) {
            const baseline = pixelBaseline.target;
            const previous = pixelTarget(before.screen, baseline.target);
            const current = pixelTarget(after.screen, baseline.target);
            if (
              sameIdentity(element, baseline.target) &&
              samePixelTarget(previous, baseline) &&
              samePixelTarget(current, baseline)
            ) {
              const first = await pixelShot(item, current!);
              if (first.crop) {
                await deps.sleep(200);
                const second = await pixelShot(item, current!);
                if (second.crop) {
                  const verified = await captureOnce(
                    item,
                    false,
                    false,
                    after.platformPresence ? 'provenance' : 'resolve',
                  );
                  usable(verified, item);
                  if (samePixelTarget(pixelTarget(verified.screen, baseline.target), baseline))
                    changed = stablePixelChange(
                      paintOver(pixelBaseline.crop, pixelBaseline.handles),
                      paintOver(first.crop, pixelBaseline.handles),
                      paintOver(second.crop, pixelBaseline.handles),
                    );
                }
              }
            }
          }
          if (postActionObservation) {
            after = postActionObservation;
            changed = true;
          }
          // The keyboard leaving proves no press where a scroll view takes, or may take, the first touch. Any other
          // change, or a read taken before the keyboard left, leaves the pass standing but unverified there.
          const firstTouch =
            item.kind === 'press' &&
            deps.platform === 'ios' &&
            changed &&
            !selectionTarget &&
            !act!.proven &&
            element !== undefined &&
            !onKeyboard(element) &&
            before.screen.keyboardVisible === true &&
            before.screen.front === 'app' &&
            after.screen.front === 'app'
              ? firstTouchOf(element)
              : 'free';
          const keyboardOnly =
            firstTouch !== 'free' && onlyKeyboardClosed(before.screen, after.screen);
          let keyboardUnverified = keyboardOnly
            ? firstTouch === 'unknown'
            : firstTouch === 'scroll-view';
          if (keyboardOnly && firstTouch === 'scroll-view') {
            changed = false;
            alreadySelected = staysSelected;
          }
          if (item.kind === 'press') {
            watching?.offer(after.screen);
            if (sequence.seenAfterTap && !selectionTarget && pressDisposition(act!) !== 'none') {
              changed = true;
              // The words count as any other change does there: the Tap passes, but unverified.
              if (firstTouch === 'scroll-view') keyboardUnverified = true;
            }
          }
          diagnostic(item, after, 'decision', 'ACCEPTED');
          metric('readback', after);
          if (item.kind === 'fill') {
            const target = element;
            act =
              (await stepUpFill(
                item,
                act!,
                target?.testID,
                (screen) =>
                  target !== undefined && screen.elements.some((e) => sameIdentity(e, target)),
              )) ?? act!;
          }
          const noMutationRefusal = !act!.ok && act!.mutation === 'none';
          // A press on an app alert's one action passes only when exactly that alert closed; it is never sent again.
          if (alertAction && act!.ok && !act!.error) {
            const closure = appAlertPressOutcome(after.screen, act!.appAlert);
            const shot = postActionTried ? postActionShot : await shoot(item);
            if (closure.outcome === 'closed') {
              const target = item.kind === 'press' ? stepTarget(item) : undefined;
              const remaining = closure.remaining ?? 0;
              emit({
                ...base(item, attempt),
                ...(ref ? { ref } : {}),
                ...(shot ? { screenshot: shot } : {}),
                ...(item.kind === 'press'
                  ? stored((target && exactSelector(target)) ?? elementSelector(alertAction))
                  : {}),
                outcome: 'pass',
                ...(item.kind === 'dialog' || remaining > 0
                  ? {
                      reason: redact(
                        [
                          ...(item.kind === 'dialog'
                            ? [`pressed the alert's only button, "${alertAction.label}"`]
                            : []),
                          ...(remaining > 0
                            ? [
                                sameFrontAppAlert(before.screen, after.screen)
                                  ? `the alert closed; ${remaining} identical alert${remaining === 1 ? '' : 's'} remain${remaining === 1 ? 's' : ''} in front`
                                  : `the alert closed; ${remaining} app alert${remaining === 1 ? '' : 's'} remain${remaining === 1 ? 's' : ''} open`,
                              ]
                            : []),
                        ].join('; '),
                      ),
                    }
                  : {}),
              });
              break;
            }
            outcome = failed(
              item,
              attempt,
              `APP_ALERT_NOT_CLOSED: the alert's button was pressed, but ${closure.outcome === 'still-open' ? 'as many alerts stayed open as before' : 'QaReN could not prove that exactly that alert closed'}; not retrying`,
              after.screen,
              shot,
              ref,
            );
            if (outcome.failure) {
              outcome.failure.subreason = 'app-alert-not-closed';
              outcome.failure.appAlert = {
                kind: 'alert',
                actions: 1,
                ...(act!.appAlert?.before !== undefined ? { stack: act!.appAlert.before } : {}),
                missing: ['outcome'],
              };
            }
            break;
          }
          if (
            item.kind === 'press' &&
            (noMutationRefusal ||
              pressDisposition(act!) === 'none' ||
              !(act!.proven || changed || alreadySelected))
          ) {
            const result = await observeLatePress(
              item,
              attempt,
              before,
              element,
              maxAttempts,
              after,
              keyboardOnly && firstTouch === 'scroll-view',
              firstTouchTaken && before.screen.keyboardVisible !== true,
            );
            if (result === 'pass') continue items;
            if (!('lateInterruption' in result)) return result;
            after = result.lateInterruption;
            changed = true;
          }
          const shot = postActionTried ? postActionShot : await shoot(item);
          const unverified =
            item.kind === 'fill' &&
            !(act!.ok && act!.proven) &&
            (act!.evidence === 'masked' ||
              act!.evidence === 'unavailable' ||
              act!.evidence === 'case-normalized');
          const recased = item.kind === 'fill' && act!.evidence === 'case-normalized';
          // A refused dialog tap may have pressed something else, so a changed screen never stands in for its proof.
          const dialogRefused = item.kind === 'dialog' && !act!.ok;
          const alertEffect =
            item.kind === 'press' && element && insideAlert(element) && !act!.proven
              ? alertPressEffect(before.screen, after.screen)
              : undefined;
          const alertOnly = alertEffect !== undefined && alertEffect !== 'changed';
          const fillReason = item.kind === 'fill' ? handlerReason(item, act!) : undefined;
          // A changed capture proves a plain scroll only when it dispatched cleanly; proven alone never does.
          const scrollDispatched = act!.ok && !act!.error && act!.executed !== false;
          if (item.kind === 'scroll') {
            const error = act!.error ? `${act!.error}; ` : '';
            if (after.screen.front !== before.screen.front) {
              outcome = withCause(
                failed(
                  item,
                  attempt,
                  `${error}the front changed from ${before.screen.front} to ${after.screen.front} during the scroll; not retrying`,
                  after.screen,
                  shot,
                ),
                'scroll_context_changed',
              );
              break;
            }
            if (!scrollDispatched && act!.mutation !== 'none') {
              outcome = withCause(
                failed(
                  item,
                  attempt,
                  `${act!.error ?? 'the scroll was not proven dispatched'}; the scroll may have moved the screen; not retrying`,
                  after.screen,
                  shot,
                ),
                'scroll_dispatch_failed',
              );
              break;
            }
            const complete = (screen: Screen) =>
              screen.front === 'app' &&
              (screen.captureCoverage?.native ?? screen.coverage?.native) === 'complete';
            if (!scrollDispatched) scrollRefused = true;
            else if (complete(before.screen) && complete(after.screen)) {
              const motion = plainBand?.container
                ? scrollMotion(
                    plainBand.container,
                    before.screen,
                    after.screen,
                    verticalScroll(item.direction),
                  )
                : 'unknown';
              if (motion === 'moved') changed = true;
              if (!changed) {
                stillScrolls += 1;
                if (motion === 'still-overflow') overflowScrolls += 1;
              } else if (
                deps.platform === 'ios' &&
                plainBand?.container &&
                listStayed(plainBand.container, before.screen, after.screen)
              ) {
                // Not only under a known cover: iOS can list a view before the list it is drawn
                // over, and only views listed after the list count as covers. Never a failure, as a
                // list at its end stays too, and never a second drag, which would press the same
                // view again.
                emit({
                  ...base(item, attempt),
                  ...(shot ? { screenshot: shot } : {}),
                  outcome: 'pass',
                  reason: redact(SCROLL_LIST_DID_NOT_MOVE),
                  scrollDetail: { status: 'list_did_not_move', attempts: stillScrolls ? 2 : 1 },
                });
                break;
              }
            }
          }
          if (
            !noMutationRefusal &&
            !dialogRefused &&
            (item.kind === 'fill'
              ? (act!.ok && act!.proven) || unverified
              : item.kind === 'scroll'
                ? scrollDispatched && changed
                : act!.proven || changed || alreadySelected)
          ) {
            const target = stepTarget(item);
            // This pass is the fallback's own press, not a later resolution of the target.
            const hiddenPass = hiddenTap?.act === act! ? hiddenTap : undefined;
            const dialog =
              act!.dialog &&
              item.kind === 'press' &&
              !promptWordsKept(act!.dialog.label, 'identifier')
                ? { ...act!.dialog, label: MASK }
                : act!.dialog;
            if (dialog)
              deps.note?.(
                `dialog-tap ${JSON.stringify({ v: 1, line: item.line, label: dialog.label, rect: dialog.rect })}`,
              );
            emit({
              ...base(item, attempt),
              ...(ref ? { ref } : {}),
              ...(shot ? { screenshot: shot } : {}),
              // A pass through hidden text stores the button actually pressed, never the hidden text;
              // an unnamed button has nothing to store.
              ...(dialog && item.kind === 'press' ? storedPrompt : stored)(
                hiddenPass
                  ? hiddenPass.id !== undefined
                    ? { id: hiddenPass.id }
                    : undefined
                  : ((target && exactSelector(target)) ??
                      (element ? elementSelector(element) : undefined)),
              ),
              outcome: 'pass',
              ...(dialog ? { dialog } : {}),
              ...(fillReason
                ? { reason: redact(fillReason) }
                : unverified && recased
                  ? {
                      reason: redact(
                        'UNVERIFIED_FILL: the field changed only the letter case, so the fill was not verified',
                      ),
                      ...(!currentInputs()?.hasStrictInputs
                        ? { caseNormalized: { chars: [...fillText(item)].length } }
                        : {}),
                    }
                  : unverified
                    ? {
                        reason: redact(
                          `UNVERIFIED_FILL: the field's final value ${act!.evidence === 'masked' ? 'reads back masked' : 'could not be read back'}, so the fill was not verified`,
                        ),
                      }
                    : alreadySelected
                      ? { reason: redact('already selected, no change') }
                      : alertOnly
                        ? {
                            unverifiedPress: true,
                            reason: redact(
                              alertEffect === 'uncaptured'
                                ? 'UNVERIFIED_PRESS: nothing behind the alert or sheet was captured while it was open; any of its buttons closes it, so the press was not verified'
                                : 'UNVERIFIED_PRESS: the alert or sheet closed and nothing behind it changed; any of its buttons closes it, so the press was not verified',
                            ),
                          }
                        : keyboardUnverified
                          ? {
                              unverifiedPress: true,
                              reason: redact(
                                'UNVERIFIED_PRESS: a scroll view may have taken this touch to close the keyboard, so the press was not verified',
                              ),
                            }
                          : hiddenPass
                            ? {
                                reason: redact(
                                  `resolved through text hidden from accessibility; tapped ${hiddenPass.id !== undefined ? 'its' : 'the'} ${hiddenButton(hiddenPass)}`,
                                ),
                              }
                            : {}),
            });
            break;
          }
          if (dialogRefused && act!.mutation !== 'none') {
            outcome = failed(
              item,
              attempt,
              `${act!.error ?? 'DIALOG_TAP_UNPROVEN: the dialog tap was not proven'}; not retrying`,
              after.screen,
              shot,
              ref,
            );
            break;
          }
          if (item.kind === 'fill' && act!.mutation !== 'none') {
            outcome = failed(
              item,
              attempt,
              `${act!.error ?? 'TEXT_ENTRY_UNVERIFIED: the fill was not verified'}; the fill may have mutated the field; not retrying`,
              after.screen,
              shot,
              ref,
            );
            break;
          }
          // Named, never decisive: a shown keyboard is no pass and a missing one no refusal by itself.
          const noKeyboard = act!.keyboardShown === false ? 'the keyboard did not open; ' : '';
          // An Android Back is sent again only after proof the first sent nothing; after a send, reads decide.
          if (
            item.kind === 'back' &&
            deps.platform === 'android' &&
            pressDisposition(act!) !== 'none'
          ) {
            const next = block.items[block.items.indexOf(item) + 1] ?? opts.nextBlockItem?.();
            const first = await readback();
            usable(first, item);
            const second = await readback();
            usable(second, item);
            if (!recoveredPressProven(next, before.screen, first.screen, second.screen))
              throw new QaDispatchError('ACTION_OUTCOME_UNCERTAIN', 'context-unverified');
            const proofShot = await shoot(item);
            emit({
              ...base(item, attempt),
              outcome: 'pass',
              ...(proofShot ? { screenshot: proofShot } : {}),
            });
            continue items;
          }
          if (item.kind !== 'press' && attempt < maxAttempts) {
            metric('replay', after);
            emit({
              ...base(item, attempt),
              ...(ref ? { ref } : {}),
              ...(shot ? { screenshot: shot } : {}),
              outcome: 'retry',
              reason: redact(
                `${act!.error ? `${act!.error}; ` : ''}${noKeyboard}${item.kind === 'scroll' && changed ? 'the scroll was not dispatched' : 'the screen did not change'}; retrying once`,
              ),
            });
            continue;
          }
          if (item.kind === 'scroll' && stillScrolls === 2) {
            // No end-of-content detector exists, so this records stillness, never a list boundary.
            emit({
              ...base(item, attempt),
              ...(shot ? { screenshot: shot } : {}),
              outcome: 'pass',
              reason: redact(
                overflowScrolls === 2
                  ? 'two scrolls were dispatched inside the scroll view and nothing moved although content extends beyond it'
                  : SCROLL_NO_VISIBLE_CHANGE,
              ),
              scrollDetail: {
                status:
                  overflowScrolls === 2 ? 'no_visible_change_content_remains' : 'no_visible_change',
                attempts: 2,
              },
            });
            break;
          }
          const unchangedScreen =
            maxAttempts === 1
              ? 'the screen did not change after recovery'
              : 'the screen did not change after two attempts';
          const unchanged = act!.error
            ? `${act!.error}; ${noKeyboard}${unchangedScreen}`
            : `${noKeyboard}${unchangedScreen}`;
          const recovering =
            item.kind === 'press' ? undefined : await recovery(item, attempt, unchanged);
          if (recovering === 'accepted') continue items;
          if (recovering === 'retry') {
            again = true;
            break;
          }
          outcome =
            recovering ??
            (act!.ok && !act!.error
              ? judged(failed(item, attempt, unchanged, after.screen, shot, ref), after.screen)
              : failed(item, attempt, unchanged, after.screen, shot, ref));
          if (item.kind === 'scroll' && scrollRefused && !recovering)
            outcome = withCause(outcome, 'scroll_dispatch_failed');
        }
        if (again) continue attempts;
        if (outcome) return outcome;
        continue items;
      } catch (caught) {
        if (isAbort(caught) || mockWorldLost()) throw caught;
        // The restart can cut off the answer to the very step that caused it.
        if (
          caught instanceof QaDispatchError &&
          caught.code === 'ACTION_OUTCOME_UNCERTAIN' &&
          actionSent &&
          leftToRestart(item) &&
          !deps.cancelled?.()
        ) {
          passToRestart(item, currentAttempt);
          continue items;
        }
        if (consumed) {
          // A stop ends a consumed item through cancellation, never through its runner, front or movement handling.
          assertActive();
          if (caught instanceof QaDispatchError && caught.code === 'RUN_CANCELLED') throw caught;
        }
        let error = caught instanceof CaptureDeadline ? new EvidenceExpired(true) : caught;
        const frontRefusal = (refusal: RefusalCause) => refuseLine(item, refusal);
        const baselineMoved = pixelMoved !== undefined && error === pixelMoved;
        const frontCandidate =
          baselineMoved ||
          error instanceof NativeCaptureError ||
          error instanceof DialogInFrontError ||
          (error instanceof ResolutionError && error.code === 'SYSTEM_DIALOG_INTERRUPTED') ||
          (error instanceof QaDispatchError &&
            (error.code === 'ACTION_OUTCOME_UNCERTAIN' || error.code === 'ACTION_CONTEXT_CHANGED'));
        if (
          !consumed &&
          !endedAtAlert &&
          frontOp &&
          deps.recoverFront &&
          !opts.frontOperation &&
          !deps.cancelled?.() &&
          (frontOp.frontStopped || frontCandidate)
        ) {
          const operation = frontOp;
          const marker = operation.frontStopped;
          const frontBudget = (): number =>
            Math.max(0, Math.min(5_000, (itemDeadline ?? Infinity) - deps.now()));
          if (frontRecovered.has(item)) {
            const named = marker
              ? await deps.failureFront?.(Math.min(1_000, frontBudget()))
              : undefined;
            if (named) return frontRefusal(named.refusal);
          } else {
            let cut: AndroidRecoveryCut | undefined;
            const recovery = await deps.recoverFront({
              marker,
              stale: operation.runnerStale,
              budgetMs: frontBudget(),
              cut: () => (cut ??= operation.cutForRecovery()),
            });
            if (recovery.kind !== 'not-applicable') {
              frontRecovered.add(item);
              if (cut) frontCut = true;
              const note = (result: 'restored' | 'held', proof: string): void => {
                try {
                  deps.note?.(
                    `play-protect-recovery scope=item line=${item.line} cut=${cut ?? 'none'} result=${result} proof=${proof}`,
                  );
                } catch {
                  /* Diagnostics cannot change recovery. */
                }
              };
              if (recovery.kind === 'held') {
                note('held', 'none');
                const named =
                  recovery.front ?? (await deps.failureFront?.(Math.min(1_000, frontBudget())));
                if (named)
                  return frontRefusal({
                    code: named.refusal.code,
                    message: `${named.refusal.message}; hold: ${recovery.reason}`,
                    ...(recovery.reason === 'runner-stale' ? { remedy: 'stale-front' } : {}),
                  });
                if (recovery.reason === 'runner-stale')
                  return frontRefusal({
                    code: 'RUNNER_COMMANDS_STALE',
                    message: RUNNER_EDGE_STALE,
                  });
              } else if (cut === 'restartable' && operation.restart(operation.restored())) {
                note('restored', 'none');
                emit({
                  ...base(item, currentAttempt),
                  outcome: 'retry',
                  reason: recovery.declined
                    ? 'a Google Play Protect prompt to send an app for a security check covered the app before the step sent anything; QaReN answered "Don\'t send" and reads the screen again'
                    : 'another window covered the app before the step sent anything and the app is back in front; QaReN reads the screen again',
                });
                cached = undefined;
                pixelBaselineTaken = false;
                pixelBaseline = undefined;
                enrichment = undefined;
                pressVetoed = undefined;
                recoveryVeto = undefined;
                pressBase = undefined;
                pressAct = undefined;
                lineRead = undefined;
                frontBase = undefined;
                mutationStarted = false;
                stepDispatched = false;
                itemDispatched = false;
                itemAuthorizations = sequence.authorizations ?? 0;
                if (interruptions.get(item.line)?.outcome !== 'dismissed')
                  interruptions.delete(item.line);
                continue attempts;
              } else if (cut === 'verify-only') {
                let proof: 'press-successor' | 'native-fill-exact' | undefined;
                try {
                  if (item.kind === 'fill') {
                    const verify = operation.takeFillVerifier();
                    if (verify && (await verify()) === 'exact') proof = 'native-fill-exact';
                  } else if (
                    (item.kind === 'press' || item.kind === 'back') &&
                    frontBase &&
                    !baselineMoved
                  ) {
                    const next =
                      block.items[block.items.indexOf(item) + 1] ?? opts.nextBlockItem?.();
                    const first = await captureScreen();
                    const second = await captureScreen();
                    if (recoveredPressProven(next, frontBase, first, second))
                      proof = 'press-successor';
                  }
                } catch (verifyError) {
                  if (isAbort(verifyError)) throw verifyError;
                }
                note('restored', proof ?? 'none');
                if (proof) {
                  const shot = await shoot(item);
                  emit({
                    ...base(item, currentAttempt),
                    ...(item.kind === 'press' ? stored(pressSelector) : {}),
                    outcome: 'pass',
                    ...(shot ? { screenshot: shot } : {}),
                  });
                  continue items;
                }
              }
            }
          }
        }
        const pressTerminal =
          item.kind === 'press' && (androidClearance || pressMayHaveActed || pressReadbackStarted);
        // Read before recovery captures again: the front this refusal was decided on.
        const refusedOnApp = latest.front === 'app';
        // A recovery probe that acts on nothing must not cost a polled step its retry budget.
        const priorRecovery = recovered.has(item) ? { state: recovered.get(item)! } : undefined;
        let recoveryIdle = false;
        const resumed = launchWait?.stored?.begun !== undefined;
        if (
          !consumed &&
          !resumed &&
          error instanceof ResolutionError &&
          !UNRECOVERABLE.has(error.code) &&
          !endedAtAlert &&
          !pressTerminal &&
          !promptPress &&
          !postActionTried &&
          !hiddenTap?.unbound &&
          !deps.cancelled?.()
        ) {
          // Recovery can move `latest` on before a later read throws.
          const first = error;
          const held = latest;
          try {
            // A missing target dismisses only a proven separate surface, never a screen's own Cancel.
            const recovering = await recovery(
              item,
              currentAttempt,
              error.message,
              undefined,
              error.code === 'TARGET_NOT_FOUND' ? 'surface' : undefined,
              undefined,
              error instanceof LatePromptError,
            );
            if (recovering === 'accepted') continue items;
            if (recovering === 'retry') continue attempts;
            if (recovering) return recovering;
            recoveryIdle = true;
          } catch (recoveryError) {
            if (isAbort(recoveryError)) throw recoveryError;
            error =
              recoveryError instanceof NativeSnapshotIncomplete
                ? withStepReason(recoveryError, first, held, item)
                : recoveryError;
          }
        }
        // Recovery found nothing to dismiss: the same read may prove the hidden text's own button.
        if (
          !consumed &&
          recoveryIdle &&
          !pressTerminal &&
          !hiddenTried &&
          !stepDispatched &&
          item.kind === 'press' &&
          item.target.quoted !== undefined &&
          deps.platform === 'ios' &&
          error instanceof ResolutionError &&
          error.code === 'TARGET_NOT_FOUND' &&
          error.missing &&
          !deps.cancelled?.()
        ) {
          hiddenTried = true;
          // Captures assign lineRead inside closures, which control-flow narrowing cannot see.
          const read = (lineRead as Observation | undefined)?.screen;
          const named = read && hiddenTextButton(item.target, read);
          // A button with neither label nor test id is armed only; its pass proves it again.
          // A merely located one arms too: its pass may scroll once and must prove it before any press.
          const element =
            named ||
            (read &&
              (hiddenTextUnnamedButton(item.target, read) ??
                hiddenTextUnnamedLocated(item.target, read)?.element));
          if (element) {
            hiddenTap = named ? { id: named.testID!, element } : { element };
            // Recovery returned without acting, so restore its state from before the probe.
            if (priorRecovery) recovered.set(item, priorRecovery.state);
            else recovered.delete(item);
            continue attempts;
          }
        }
        // A saved Android first Tap whose stored selector missed on the launch screen waits once for that selector,
        // within the launch allowance it already holds, instead of re-walking its authored line (AI-867).
        const storedRefusal = ordinaryTapRefusal;
        if (
          !consumed &&
          replay &&
          opts.origin === 'plan' &&
          !opts.login &&
          opts.recover !== false &&
          deps.platform === 'android' &&
          item.kind === 'press' &&
          item.target.exact !== undefined &&
          item.target.quoted !== undefined &&
          launchWait !== undefined &&
          launchWait.afterTap === undefined &&
          !pressTerminal &&
          !postActionTried &&
          !stepDispatched &&
          !itemDispatched &&
          !mutationStarted &&
          (sequence.authorizations ?? 0) === itemAuthorizations &&
          !frontCut &&
          !frontOp?.frontStopped &&
          storedRefusal !== undefined &&
          error === storedRefusal.error &&
          storedRefusal.error.code === 'REPLAY_SELECTOR' &&
          !deps.cancelled?.() &&
          storedLaunchEntry(item, storedRefusal.before.screen, deps.login?.marker)
        ) {
          // Consumed before any await: the allowance is never renewed or extended from here, and only the login
          // handover below gives it back, with its start unchanged.
          const deadline = launchWait.startedAt + WAIT_BUDGET_MS;
          consumed = {
            item,
            lastAdmitted: storedRefusal.before,
            pressAuthorized: false,
          };
          const { startedAt, sinceLink } = launchWait;
          launchWait = undefined;
          try {
            const observation = await launchTarget(item, deadline, 'stored');
            assertActive();
            if (observation && observation !== 'left-app') {
              cached = { item, observation };
              continue attempts;
            }
            // Nothing was sent, so the stored refusal re-walks the line. What carries its quote on the login screen
            // is not the saved target, so that ends here instead.
            if (
              observation === undefined &&
              loginAfterWait(item) &&
              waitEnd &&
              !launchIdentityShown(item, waitEnd)
            ) {
              consumed = undefined;
              launchWait = {
                startedAt,
                sinceLink,
                stored: {
                  item,
                  begun: new ResolutionError({
                    refuse: 'TARGET_NOT_FOUND',
                    reason: storedLaunchMiss(item.target, sinceLink),
                    missing: true,
                  }),
                  lastRead: waitEnd,
                },
              };
            } else
              error = new ResolutionError(
                observation === 'left-app'
                  ? {
                      refuse: 'TARGET_NOT_FOUND',
                      reason: storedLaunchOtherSurface(sinceLink),
                      missing: true,
                    }
                  : {
                      refuse: LAUNCH_MISS,
                      reason: storedLaunchMiss(item.target, sinceLink),
                      missing: true,
                    },
              );
          } catch (pollError) {
            if (isAbort(pollError)) throw pollError;
            assertActive();
            // A read that failed ends the item with its own refusal; it is never read as absence.
            error = pollError;
          }
        }
        // Only an absent quoted target qualifies; disabled, ambiguous, stored and offscreen misses keep their class.
        const allowance = launchWait;
        // Set when a Tap's wait ended in its own failure: that failure is a definite step failure only if the
        // read it reports, not just the newest capture, has the app in front.
        let tapWaitEnded = false;
        // The launch allowance ended after a link line. Its miss carries the code a Fill's second look asks for, but
        // the wait has already looked for 15 s.
        let linkWaitEnded = false;
        // What recovery recorded for this step. A Tap's wait opens only when recovery found nothing to
        // dismiss (`no-candidate`) or dismissed something earlier; any other veto, the previous-plan-press
        // veto or a withheld clause keeps the step's immediate result and receipt. The veto of recovery's
        // latest read counts too: a dismissal record on the line does not hide it.
        const recoveryRecord = interruptions.get(item.line);
        // Recovery assigns recoveryVeto inside a closure, which control-flow narrowing cannot see.
        const latestVeto = recoveryVeto as
          | { item: Item; veto: InterruptionDiagnostic['veto'] }
          | undefined;
        const recoveryLeavesWait =
          pressVetoed !== item &&
          interruptionWithheld?.item !== item &&
          (latestVeto?.item !== item || latestVeto.veto === 'no-candidate') &&
          (recoveryRecord === undefined ||
            recoveryRecord.outcome === 'dismissed' ||
            (recoveryRecord.outcome === 'vetoed' && recoveryRecord.veto === 'no-candidate'));
        // An authored quoted Android Fill whose target was refused on the app before the item sent any
        // action of its own decides once more, on a fresh ordinary read after the launch poll's cadence.
        const decidesAgain = (): boolean =>
          !consumed &&
          redecide === 'unused' &&
          item.kind === 'fill' &&
          deps.platform === 'android' &&
          item.target.quoted !== undefined &&
          item.target.exact === undefined &&
          error instanceof ResolutionError &&
          error.code === 'TARGET_NOT_FOUND' &&
          refusedOnApp &&
          !itemDispatched &&
          !deps.cancelled?.();
        if (
          !consumed &&
          allowance &&
          // A saved Fill's wait looks for its stored selector alone, so the plan line's second look comes first.
          !(allowance.stored && decidesAgain()) &&
          // The allowance a Tap or Open link armed observes the app only: a refusal decided on another surface keeps
          // its result.
          (allowance.afterTap === undefined || (refusedOnApp && recoveryLeavesWait)) &&
          !pressTerminal &&
          !stepDispatched &&
          (item.kind === 'press' || item.kind === 'fill') &&
          item.target.quoted !== undefined &&
          error instanceof ResolutionError &&
          error.code === 'TARGET_NOT_FOUND' &&
          error.missing &&
          !deps.cancelled?.()
        ) {
          launchWait = undefined;
          if (allowance.stored) allowance.stored.begun ??= error;
          // From here the wait's own reads supply the failure's screen. Recovery's `no-candidate` record
          // describes the read before them and adds no words or advice, so it goes; a dismissal stays.
          if (
            allowance.afterTap !== undefined &&
            recoveryRecord?.outcome === 'vetoed' &&
            recoveryRecord.veto === 'no-candidate'
          )
            interruptions.delete(item.line);
          try {
            const observation = await launchTarget(
              item,
              allowance.startedAt + WAIT_BUDGET_MS,
              allowance.afterTap !== undefined ? 'tap' : 'launch',
              allowance.stored,
            );
            if (observation && observation !== 'left-app') {
              // Recovery returned without acting to reach this poll, so restore its state from before the probe.
              if (priorRecovery) recovered.set(item, priorRecovery.state);
              else recovered.delete(item);
              cached = { item, observation };
              continue attempts;
            }
            const armedAt =
              allowance.afterTap ?? (allowance.stored ? undefined : allowance.sinceLink);
            if (armedAt === undefined)
              error = new ResolutionError({
                refuse: LAUNCH_MISS,
                reason: allowance.stored
                  ? storedLaunchMiss(allowance.stored.item.target, allowance.sinceLink)
                  : `the first step after launch found its target absent for ${WAIT_BUDGET_MS / 1000} s${preparationResets ? `, the screen changed ${preparationResets} times during the presence read` : ''}`,
                missing: true,
              });
            else {
              tapWaitEnded = allowance.afterTap !== undefined;
              linkWaitEnded = !tapWaitEnded;
              const link = allowance.afterLink || allowance.afterTap === undefined;
              const armedBy = `the ${link ? 'link' : 'Tap'} at line ${armedAt}`;
              error = new ResolutionError({
                refuse: 'TARGET_NOT_FOUND',
                reason: `${error.message.slice(error.code.length + 2)}; ${
                  observation === 'left-app'
                    ? `another surface was in front of the app while the step waited for it after ${armedBy}`
                    : `the step did not find it within its ${WAIT_BUDGET_MS / 1000} s allowance after ${armedBy}`
                }`,
                missing: true,
              });
            }
          } catch (pollError) {
            if (isAbort(pollError)) throw pollError;
            // A poll that could not read keeps its allowance: a runner restart below resumes it.
            launchWait = allowance;
            error = pollError;
          }
          if (error instanceof ResolutionError)
            try {
              const late = await lateLogin(
                item,
                currentAttempt,
                error.message,
                'surface',
                allowance.stored !== undefined,
              );
              if (late === 'accepted') continue items;
              if (late === 'retry') continue attempts;
              if (late) return late;
              // As before the wait: a record that recovery found nothing to dismiss adds nothing to a Tap's failure.
              const record = interruptions.get(item.line);
              if (tapWaitEnded && record?.outcome === 'vetoed' && record.veto === 'no-candidate')
                interruptions.delete(item.line);
            } catch (recoveryError) {
              if (isAbort(recoveryError)) throw recoveryError;
              error = recoveryError;
            }
          if (allowance.stored) {
            // A runner restart below goes back into this wait, never to a look by the plan's text.
            launchWait = allowance;
          }
        }
        if (!linkWaitEnded && decidesAgain() && error instanceof ResolutionError) {
          redecide = error;
          emit({
            ...base(item, currentAttempt),
            outcome: 'retry',
            reason: redact(`${error.message.replace(/\.$/, '')}; deciding again on a fresh read`),
          });
          // The fresh pass is judged on its own: no launch poll after it but a saved step's, no veto or
          // undismissed interruption record carried from this one (the retry row above keeps it).
          if (!launchWait?.stored) launchWait = undefined;
          pressVetoed = undefined;
          recoveryVeto = undefined;
          if (interruptions.get(item.line)?.outcome !== 'dismissed')
            interruptions.delete(item.line);
          // This pass's diagnostics now belong to the retry row; a cancelled pause must not carry them on.
          interruptionWithheld = undefined;
          overlayRows.delete(item.line);
          scrollBands.delete(item.line);
          groundProofs.delete(item.line);
          targetRows.delete(item.line);
          try {
            await pause(WAIT_POLL_MS);
            // Recovery returned without acting, so restore its state from before the probe.
            if (priorRecovery) recovered.set(item, priorRecovery.state);
            else recovered.delete(item);
            continue attempts;
          } catch (pauseError) {
            if (isAbort(pauseError)) throw pauseError;
            error = pauseError;
          }
        }
        // QaReN's own runner may be what failed. A step that has sent nothing asks it before any
        // verdict: a runner that came back starts the step again, one that stays down is the refusal.
        // The re-walk's login look comes straight after the read that showed the login screen.
        const loginNext = replay && launchWait?.stored !== undefined;
        if (
          !consumed &&
          !endedAtAlert &&
          !loginNext &&
          deps.recoverRunner &&
          opts.recover !== false &&
          !mutationStarted &&
          (sequence.authorizations ?? 0) === itemAuthorizations &&
          !pressTerminal &&
          !postActionTried &&
          !deps.cancelled?.()
        ) {
          const asked = deps.now();
          const runner = await deps.recoverRunner();
          if (runner === 'relaunched') {
            // The restart is QaReN's own time, so the step's budgets resume where they stood.
            const spent = deps.now() - asked + (error instanceof RunnerQuestion ? error.heldMs : 0);
            budget.startedAt += spent;
            if (budget.deadline !== undefined) budget.deadline += spent;
            itemStartedAt = budget.startedAt;
            itemDeadline = budget.deadline;
            if (launchWait) launchWait.startedAt += spent;
            emit({ ...base(item, currentAttempt), outcome: 'retry', reason: RUNNER_RELAUNCHED });
            // Recovery returned without acting, so restore its state from before the probe.
            if (priorRecovery) recovered.set(item, priorRecovery.state);
            else recovered.delete(item);
            // The next attempt is judged on reads of the restarted runner only, as a fresh pass is.
            cached = undefined;
            pixelBaselineTaken = false;
            pixelBaseline = undefined;
            enrichment = undefined;
            pressVetoed = undefined;
            recoveryVeto = undefined;
            if (interruptions.get(item.line)?.outcome !== 'dismissed')
              interruptions.delete(item.line);
            continue attempts;
          }
          if (runner === 'down') return refuseRunnerDown(item);
          if (runner === 'app-changed') {
            appProcessLost('app-process-changed');
            error = processChanged();
          }
        }
        // The runner answered (or was not asked): the deferred result stands, emitted only now.
        if (error instanceof RunnerQuestion) return error.answer();
        const useBackFront =
          item.kind === 'back' &&
          error instanceof QaDispatchError &&
          error.code === 'ACTION_OUTCOME_UNCERTAIN' &&
          error.uncertainReason === 'context-unverified' &&
          deps.frontAfterBack !== undefined;
        const refusedRead =
          error instanceof NativeCaptureError ||
          error instanceof DialogInFrontError ||
          (error instanceof ResolutionError && error.code === 'SYSTEM_DIALOG_INTERRUPTED');
        const interrupted =
          error instanceof QaDispatchError &&
          (error.code === 'ACTION_OUTCOME_UNCERTAIN' || error.code === 'ACTION_CONTEXT_CHANGED');
        const front =
          !consumed &&
          deps.platform === 'android' &&
          !useBackFront &&
          (refusedRead || interrupted) &&
          !deps.cancelled?.()
            ? await deps.failureFront?.(Math.min(1_000, (itemDeadline ?? Infinity) - deps.now()))
            : undefined;
        const skipFailureStill =
          error instanceof QaDispatchError ||
          error instanceof EvidenceExpired ||
          (error instanceof ResolutionError &&
            (error.code === 'APP_PROCESS_CHANGED' ||
              error.code === 'APP_PROCESS_UNKNOWN' ||
              (item.kind === 'check' && !item.literal))) ||
          deps.cancelled?.();
        if (front) {
          assertActive();
          if (!postActionTried && !skipFailureStill && !(error instanceof NativeCaptureError))
            await shoot(item, true);
          if (
            !mutationStarted &&
            !itemDispatched &&
            !(error instanceof QaDispatchError && error.code === 'ACTION_OUTCOME_UNCERTAIN')
          ) {
            const { message } = front.refusal;
            targetRows.delete(item.line);
            overlayRows.delete(item.line);
            groundProofs.delete(item.line);
            scrollBands.delete(item.line);
            emit({ ...base(item, currentAttempt), outcome: 'fail', reason: message });
            return {
              block: { key: block.slug, outcome: 'fail', source: 'discovered' },
              rows,
              ...(privateFills.length ? { privateFills } : {}),
              ...(recoveries ? { recoveries } : {}),
              failure: { step: item.line, seen: message },
              refusal: refuseItem(item, front.refusal),
            };
          }
        }
        // A consumed item reports only its own admitted read, never a rejected latest.
        const reported = consumed?.lastAdmitted.screen ?? latest;
        if (error instanceof RenderError)
          return failed(
            item,
            currentAttempt,
            error.message,
            reported,
            undefined,
            undefined,
            false,
            false,
          );
        if (
          error instanceof NativeSnapshotIncomplete ||
          error instanceof PrivateInputCaptureError ||
          error instanceof NativeCaptureError
        )
          return captureRefusal(item, currentAttempt, error, front?.clause);
        if (
          !(error instanceof JevError) &&
          !(error instanceof ResolutionError) &&
          !(error instanceof EvidenceExpired) &&
          !(error instanceof QaDispatchError)
        )
          throw error;
        if (error instanceof JevError) resolvedBy = 'jev';
        const refusal =
          error instanceof JevError && error.isRefusal
            ? { code: error.code, message: error.message }
            : undefined;
        if (
          tapOcclusion &&
          !pressMayHaveActed &&
          (error instanceof EvidenceExpired ||
            (error instanceof QaDispatchError && error.code === 'TARGET_MOVED_BEFORE_DISPATCH'))
        ) {
          return failed(
            item,
            currentAttempt,
            [
              ...occlusionReason(tapOcclusion),
              error instanceof EvidenceExpired
                ? '; the step ran out of time before it could try again'
                : '; the next action was stopped before it was sent',
            ],
            reported,
            undefined,
            undefined,
            false,
            'TARGET_NOT_FOUND',
          );
        }
        const shot = front
          ? undefined
          : postActionTried
            ? postActionShot
            : skipFailureStill
              ? undefined
              : refusal
                ? await shoot(item).catch((error) => {
                    if (isAbort(error)) throw error;
                    return undefined;
                  })
                : await shoot(item);
        const miss =
          replay &&
          !consumed &&
          !frontCut &&
          !mutationStarted &&
          !pressTerminal &&
          item.kind !== 'check' &&
          error instanceof ResolutionError &&
          error.code === 'REPLAY_SELECTOR';
        // The re-walk of this line still follows that launch, Tap or link: it spends the allowance this pass left unused.
        if (miss && launchWait) {
          const { afterTap, afterLink, sinceLink, startedAt } = launchWait;
          if (afterTap !== undefined)
            sequence.tapWait = { line: afterTap, startedAt, ...(afterLink ? { link: true } : {}) };
          else if (item.kind === 'press' || item.kind === 'fill')
            sequence.launchWait = launchWait.stored
              ? launchWait
              : { startedAt, sinceLink, stored: { item } };
        }
        // The same code from a capture, such as the read after a press, is not the Tap's own decision and
        // keeps ending as a failed step.
        const undecidedTap =
          error instanceof ResolutionError &&
          UNDECIDED_TAP.has(error.code) &&
          error === ordinaryTapRefusal?.error;
        const resolutionRefusal =
          error instanceof ResolutionError &&
          (undecidedTap ||
            error.code === 'APP_PROCESS_UNKNOWN' ||
            error.code === 'SCROLL_NAVIGATED' ||
            SENT_NOTHING_REFUSALS.has(error.code) ||
            error.code.startsWith('DEV_REDBOX_'))
            ? {
                code: error.code,
                // The receipt adds the code itself; an overlay refusal's message must not repeat it.
                message: undecidedTap
                  ? `${error.message.slice(error.code.length + 2)}; ${QUOTE_THE_TARGET}`
                  : error.code.startsWith('DEV_REDBOX_') || SENT_NOTHING_REFUSALS.has(error.code)
                    ? error.message.slice(error.code.length + 2)
                    : error.message,
              }
            : undefined;
        // Android: a planned Back whose dispatch context was lost afterwards is judged from one
        // read of what is in front; nothing is sent again and the app is not reopened.
        const backFront =
          useBackFront && deps.frontAfterBack && !deps.cancelled?.()
            ? judgeBackFront(
                await deps.frontAfterBack().catch((frontError: unknown) => {
                  if (isAbort(frontError)) throw frontError;
                  return undefined;
                }),
              )
            : undefined;
        if (backFront?.kind === 'left') {
          const left = failed(item, currentAttempt, backFront.seen, latest, shot);
          return left.failure
            ? {
                ...left,
                failure: {
                  ...left.failure,
                  subreason: BACK_LEFT_APP,
                  suggestion: BACK_LEFT_APP_NEXT,
                },
              }
            : left;
        }
        const read = (lineRead as Observation | undefined)?.screen;
        const tapDiagnostic =
          item.kind === 'press' &&
          !itemDispatched &&
          ordinaryTapRefusal &&
          error === ordinaryTapRefusal.error &&
          read &&
          quotedTapDiagnostic(
            item,
            read,
            ordinaryTapRefusal.error.code,
            captured.get(read)?.id === ordinaryTapRefusal.observation
              ? ordinaryTapRefusal.exclusions
              : undefined,
          );
        if (tapDiagnostic) {
          const { candidateExclusions: _previous, ...facts } = targetRows.get(item.line) ?? {};
          targetRows.set(item.line, {
            ...facts,
            ...(tapDiagnostic.exclusions.length
              ? { candidateExclusions: [...tapDiagnostic.exclusions] }
              : {}),
          });
        }
        const caughtOutcome = withSubreason(
          failed(
            item,
            currentAttempt,
            `${error.message}${error instanceof EvidenceExpired && error.itemExpired ? lineLimitNote(item, 'the target could be decided') : ''}${front?.clause ?? (backFront?.kind === 'named' ? backFront.clause : '')}${
              !miss && (terminalWaitMiss || (error instanceof ResolutionError && error.missing))
                ? loginNeverBegan(item, reported)
                : ''
            }`,
            reported,
            shot,
            undefined,
            miss,
            error instanceof ResolutionError && TARGET_CODES.has(error.code)
              ? error.code
              : error instanceof EvidenceExpired && error.itemExpired && targetPending
                ? 'TARGET_NOT_FOUND'
                : false,
            undefined,
            false,
            false,
            terminalWaitMiss && error instanceof EvidenceExpired
              ? { nameAppAlert: true, keyboardMiss: keyboardMissOf(item) }
              : undefined,
          ),
          error instanceof QaDispatchError && error.code === 'ACTION_OUTCOME_UNCERTAIN'
            ? uncertainReason(error.uncertainReason)
            : undefined,
        );
        if (
          tapDiagnostic &&
          tapDiagnostic.advice === 'unique-id' &&
          caughtOutcome.failure &&
          caughtOutcome.failure.subreason !== 'previous-plan-press' &&
          interruptions.get(item.line)?.provenance !== 'ownership'
        )
          caughtOutcome.failure.suggestion = QUOTED_TAP_UNIQUE_ID;
        if (
          item.kind === 'scroll' &&
          item.until?.quoted === undefined &&
          error instanceof ResolutionError &&
          error.code === 'VISIBILITY_UNSURE' &&
          caughtOutcome.failure
        )
          caughtOutcome.failure.suggestion ??= QUOTE_THE_SCROLL_TARGET;
        const storedWait =
          consumed && item.kind === 'press'
            ? { item, lastRead: consumed.lastAdmitted.screen }
            : launchWait?.stored;
        if (
          storedWait?.lastRead &&
          caughtOutcome.failure &&
          error instanceof ResolutionError &&
          error.code === LAUNCH_MISS &&
          storedTargetElsewhere(storedWait.item, storedWait.lastRead)
        )
          caughtOutcome.failure.suggestion = STORED_TARGET_ELSEWHERE;
        const cause = refusal ?? resolutionRefusal;
        return {
          ...(error instanceof ResolutionError && error.missing
            ? consumed
              ? // Only this item's admitted app read proves a definite step failure.
                consumed.lastAdmitted.screen.front === 'app' && caughtOutcome.failure
                ? { ...caughtOutcome, failure: { ...caughtOutcome.failure, kind: 'step' as const } }
                : caughtOutcome
              : judged(caughtOutcome, tapWaitEnded ? (newest ?? latest) : latest)
            : caughtOutcome),
          ...(cause ? { refusal: refuseItem(item, cause) } : {}),
        };
      }
    }
  }
  const unproven = drawNotProven();
  if (unproven) return unproven;
  return {
    block: { key: block.slug, outcome: 'pass', source: 'discovered' },
    rows,
    ...(privateFills.length ? { privateFills } : {}),
    ...(recoveries ? { recoveries } : {}),
  };
}

// A result decided before anything was sent, held back until QaReN's own runner has been asked.
class RunnerQuestion extends Error {
  constructor(
    readonly answer: () => WalkOutcome,
    readonly heldMs = 0,
  ) {
    super('the runner is asked before this result');
    this.name = 'RunnerQuestion';
  }
}

class RenderError extends Error {
  constructor() {
    super('the app is showing a React Native error screen');
  }
}

// A runner refusal before any tap keeps its own code; anything that may have tapped is unconfirmed.
function doubleTapRefusal(act: ActResult): { code: string; message: string } | undefined {
  if (pressDisposition(act) !== 'none') return undefined;
  const match = /\b(DOUBLE_TAP_UNSUPPORTED|RN_FAST_RUNNER_STALE): (.+)$/s.exec(act.error ?? '');
  return match ? { code: match[1], message: match[2] } : undefined;
}

// The streamed row channel cannot be retracted, so it carries no text, reason, selector or app identifier.
export function valueFree(row: Omit<LedgerRow, 'reason'>): LedgerRow {
  const {
    operationId,
    origin,
    line,
    attempt,
    kind,
    resolvedBy,
    t,
    outcome,
    screenshot,
    timing,
    reactCoverage,
    reactConnections,
  } = row;
  return {
    block: '',
    ...(origin ? { origin } : {}),
    operationId,
    line,
    text: '',
    attempt,
    kind,
    resolvedBy,
    t,
    outcome,
    ...(row.unverifiedPress ? { unverifiedPress: true } : {}),
    ...(row.unverifiedDraw ? { unverifiedDraw: true } : {}),
    ...(row.method ? { method: row.method } : {}),
    ...(row.keyboardCleared ? { keyboardCleared: row.keyboardCleared } : {}),
    ...(row.firstTouchTaken ? { firstTouchTaken: true } : {}),
    ...(row.implicitWaitMs !== undefined ? { implicitWaitMs: row.implicitWaitMs } : {}),
    ...(row.retryCause ? { retryCause: row.retryCause } : {}),
    ...(row.devError ? { devError: row.devError } : {}),
    ...(row.scrollDetail ? { scrollDetail: row.scrollDetail } : {}),
    ...(row.scrollBand ? { scrollBand: row.scrollBand } : {}),
    ...(row.groundProof ? { groundProof: row.groundProof } : {}),
    ...(row.interruption ? { interruption: row.interruption } : {}),
    ...(row.overlayChecks ? { overlayChecks: row.overlayChecks } : {}),
    ...(row.collapsed ? { collapsed: row.collapsed } : {}),
    ...(row.candidateExclusions ? { candidateExclusions: row.candidateExclusions } : {}),
    ...(row.coveredBy ? { coveredBy: row.coveredBy } : {}),
    ...(row.entryMismatch ? { entryMismatch: row.entryMismatch } : {}),
    ...(row.screenshotWithheld ? { screenshotWithheld: row.screenshotWithheld } : {}),
    ...(row.drawnText ? { drawnText: row.drawnText } : {}),
    ...(row.drawnCause ? { drawnCause: row.drawnCause } : {}),
    ...(row.coverUnproven ? { coverUnproven: row.coverUnproven } : {}),
    ...(row.inconclusivePresses ? { inconclusivePresses: row.inconclusivePresses } : {}),
    ...(row.pressOutcomeUnknown ? { pressOutcomeUnknown: row.pressOutcomeUnknown } : {}),
    ...(row.taps ? { taps: row.taps } : {}),
    ...(row.link ? { link: row.link } : {}),
    ...(screenshot ? { screenshot } : {}),
    ...(timing ? { timing } : {}),
    ...(reactCoverage ? { reactCoverage } : {}),
    ...(reactConnections ? { reactConnections } : {}),
  };
}

// Fixed, value-free words for QaReN's own runner: nothing here comes from the app or the plan.
const RUNNER_RELAUNCHED =
  'QaReN restarted its own device runner, which had stopped answering before this step sent anything; the step starts again';
const RUNNER_DOWN =
  "QaReN's own device runner stopped answering before this step sent anything, and QaReN could not bring it back; nothing was sent to the app, and neither the app nor the plan is the cause";

const processChanged = (): ResolutionError =>
  new ResolutionError({
    refuse: 'APP_PROCESS_CHANGED',
    reason: 'the app restarted or crashed during the run',
  });

// For a Tap or dialog step directly in front of the restart line, whose own effect is never read.
const LEFT_TO_RESTART =
  'UNVERIFIED_PRESS: the step was sent; the next line, Wait for the app to restart, judges what it did';
const RESTART_LIMIT = `the ${RESTART_WAIT_MS / 1000} s this line allows`;
const RESTART_KEPT = `the app's process did not change within ${RESTART_LIMIT}, so the app did not restart; a reload of its JavaScript alone needs no restart line`;
const RESTART_UNPROVEN =
  "the restart is not proven: QaReN could not read the app's process, so it cannot tell whether the app restarted";
const RESTART_LAUNCHER =
  'The app restarted, but the Expo dev launcher is in front instead of the app. QaReN does not open the app again itself. On Expo SDK 56 the Android dev launcher does not reopen the last app after a restart. Run this plan on an installed release build with `--installed-app`, or use Expo SDK 57 or later.';
const RESTART_NO_CONTENT = 'the app restarted but showed no content';
const RESTART_MOVE_SUGGESTION =
  'The app restarted before the plan reached `Wait for the app to restart`. Put that line directly after the step that restarts the app.';

// A blank splash screen has views but nothing a user could read or use.
const showsContent = (screen: Screen): boolean =>
  screen.front === 'app' &&
  !screen.renderError &&
  (screen.captureCoverage?.native ?? screen.coverage?.native) === 'complete' &&
  (screen.visibleText.some((text) => text.trim() !== '') ||
    screen.elements.some(
      (element) =>
        !element.offscreen &&
        !element.hiddenInView &&
        ['button', 'input', 'switch', 'link', 'cell'].includes(element.kind),
    ));

const ANDROID_PROCESS_ADVICE =
  "Check the app's crash log. Android can also end an app itself, for example after a permission is revoked or while another app is in front.";
const RESTART_LINE_SUGGESTION =
  'If the plan restarts the app on purpose, add `Wait for the app to restart` right after the step that does it.';

// Android's process change, at the first line the process was not proven at; later lines ran in that gap too.
export function androidProcessFailure(
  { line, through, atRestart }: ProcessStanding,
  fallbackLine: number,
  suggestion = RESTART_LINE_SUGGESTION,
): LedgerFailure {
  const step = line ?? fallbackLine;
  const when =
    through !== undefined && through > step
      ? `between line ${step} and line ${through}`
      : 'during the run';
  return {
    step,
    seen: `APP_PROCESS_CHANGED: the app restarted or crashed ${when}. ${ANDROID_PROCESS_ADVICE}`,
    ...(atRestart ? {} : { suggestion }),
  };
}

const processUnknown = (): ResolutionError =>
  new ResolutionError({
    refuse: 'APP_PROCESS_UNKNOWN',
    reason:
      'the iOS runner does not report the app process; rebuild it from this checkout (RN_RUNNER_BUILD=local)',
  });

async function readAppProcess(
  read: () => Promise<number | undefined>,
): Promise<number | undefined> {
  try {
    return await read();
  } catch (error) {
    if (isAbort(error)) throw error;
    throw new ResolutionError({
      refuse: 'APP_PROCESS_UNKNOWN',
      reason: "QaReN could not read the app's single process on the device",
    });
  }
}

function guardAppProcess(guard: WalkerDeps['appProcess'], observed: number | undefined): void {
  if (!guard) return;
  if (guard.expected === undefined) {
    if (observed === undefined) throw processUnknown();
    guard.expected = observed;
    return;
  }
  if (observed !== guard.expected) throw processChanged();
}

export interface BlockStore {
  appRoot: string;
  platform: BlockPlatform;
  appId: string;
  scope?: CorpusScope;
}

function storedFor(block: Block, store: BlockStore): StoredBlock | undefined {
  let text: string | null;
  try {
    text = loadBlock(store.appRoot, block.slug, store.scope);
  } catch (error) {
    if (isAbort(error)) throw error;
    return undefined;
  }
  const stored = text === null ? undefined : readBlock(text);
  return stored && !('invalid' in stored) && storedFits(block, stored, text!, store)
    ? stored
    : undefined;
}

const exact = (selector: Selector): Target =>
  selector.id !== undefined
    ? { quoted: selector.id, phrase: selector.id, exact: 'id' }
    : { quoted: selector.text!, phrase: selector.text!, exact: 'text' };

// What a replayed Wait or Scroll until looks for. A line that quotes words is judged by them, as in the walk that
// saved it: the element that carried them may show others now, and its testID alone would pass.
function replayTarget(
  selector: Selector,
  authored: Target | undefined,
  mayWrap = false,
): { target: Target; declared?: Target; stored?: Selector } {
  const quoted = authored?.quoted;
  // The line quotes a field's testID, and its native wrapper is what the saved block replays against.
  const wrapper = mayWrap && quoted !== undefined && selector.id === quoted + PRESSABLE_SUFFIX;
  if (authored && quoted !== undefined && quoted !== (selector.id ?? selector.text) && !wrapper)
    return { target: authored, stored: selector };
  return { target: exact(selector), ...(authored ? { declared: authored } : {}) };
}

function replayUntil(selector: Selector, authored: Target | undefined) {
  const { target: until, ...saved } = replayTarget(selector, authored);
  return { until, ...saved };
}

// Only a presence Wait on iOS saves a wrapper (wrapperPresence). Elsewhere such a testID is a button's own.
const savesWrapper = (stored: StoredBlock, raw: string): boolean =>
  stored.header.platform === 'ios' && presenceQuote(raw) !== undefined;

export function replayBlock(block: Block, stored: StoredBlock): Block {
  return {
    ...block,
    items: block.items.map((item, i): Item => {
      const step = stored.steps[i];
      // A person waits for the words they were shown: the cue and the target stay the plan's own, and a stored
      // selector that missed would ask them again with a second full limit.
      if (item.kind === 'wait' && (item.precondition || item.person !== undefined)) return item;
      if (item.kind === 'wait') {
        const wraps = savesWrapper(stored, item.raw);
        return { ...item, ...replayTarget(step.selector!, item.target, wraps) };
      }
      if (item.kind === 'press' || item.kind === 'fill' || item.kind === 'draw')
        return {
          ...item,
          target: exact(step.selector!),
          declared: item.target,
        };
      if (item.kind === 'scroll' && item.until)
        return { ...item, ...replayUntil(step.until!, item.until) };
      return item;
    }),
  };
}

// Wait forms that ask only for presence: Wait for "<id>", Wait for "<id>" to appear, Wait until "<id>" appears.
// Every other form (is visible, shows up, a qualifier before the quote), a block start and Scroll-until keep
// today's evidence.
const PRESENCE_WAIT =
  /^wait\s+(?:for\s+(?:"([^"]+)"|“([^”]+)”)(?:\s+to\s+appear)?|until\s+(?:"([^"]+)"|“([^”]+)”)\s+appears)$/i;

// A block's starts on: line, as the parser reads it (plan.ts STARTS_ON). A saved login block rebuilds it as a plain
// Wait with this raw line and no precondition flag (loginBlock), so the line itself is what marks it there.
const BLOCK_START = /^starts?\s+on:/i;

// The fixed, value-free words of a Wait row that passed on a text input hidden in place: presence of a native
// input carrying the id, never which React input it is.
export const HIDDEN_PRESENT_REASON =
  'present: Android reports a native text input carrying this id, not visible to the user (hidden in place)';

// The fixed, value-free words of a Wait row that passed on the one native wrapper of a React-only field.
export const WRAPPER_PRESENT_REASON =
  'present: iOS exposes this field only through its one native wrapper, whose React view holds no other input';

// The fixed, value-free words of a person step whose target needed nobody.
export const ALREADY_ON_SCREEN_REASON =
  'the target was already on screen when this step began, so this run does not show that the person acted';

// The quote of a plan line written in a presence form, or undefined for every other form.
function presenceQuote(raw: string): string | undefined {
  const match = PRESENCE_WAIT.exec(withoutWaitLimit(planLineBody(raw).trim()));
  return match ? (match[1] ?? match[2] ?? match[3] ?? match[4]) : undefined;
}

// Read from the authored line, so a stored id replays under the same words as the walk that saved it: the
// line must quote the target itself (a field's line replayed by its native wrapper's testID does not).
export function presenceWait(item: Item): boolean {
  if (item.kind !== 'wait' || item.precondition || item.target.exact === 'text') return false;
  const quote = presenceQuote(item.raw);
  return quote !== undefined && quote === item.target.quoted;
}

// What a Wait's hidden-in-place advice names, from the read failure.screen shows: a saved login block's starts on:
// first (it counts only visible evidence, whatever the element; an authored block start keeps its precondition and
// fails before this advice), then a non-input (no Wait form counts it), then a Wait not in a presence form, then the
// first condition that read lacks.
function hiddenInPlaceNeed(item: Item, element: Element, screen: Screen): HiddenInPlaceNeed {
  if (BLOCK_START.test(planLineBody(item.raw).trim())) return 'block-start';
  const gap = hiddenInputGap(element, screen);
  if (gap === 'not-input') return gap;
  return presenceWait(item) ? (gap ?? 'unmet') : 'form';
}

// A saved block replayed on its own, as the login recovery does: every target is its stored identity, except the
// words a Wait or Scroll until quotes (replayTarget).
export function loginBlock(slug: string, stored: StoredBlock): Block {
  const { steps } = stored;
  if (!loginStepsAllowed(steps))
    throw new Error('a login block cannot contain a keyboard action or a person step');
  const items = steps.map((step, i): Item => {
    const at = { line: i + 1, raw: step.raw, source: 'grammar' as const };
    switch (step.kind) {
      case 'press':
        return {
          kind: step.kind,
          target: exact(step.selector!),
          ...(step.double ? { double: true as const } : {}),
          ...at,
        };
      case 'wait':
        return {
          kind: 'wait',
          ...replayTarget(
            step.selector!,
            authoredTarget(planLineBody(step.raw)),
            savesWrapper(stored, step.raw),
          ),
          ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
          ...at,
        };
      case 'fill':
        return {
          kind: 'fill',
          target: exact(step.selector!),
          ...(step.input !== undefined
            ? { input: step.input, ...(step.sensitivity ? { sensitivity: step.sensitivity } : {}) }
            : { text: step.text! }),
          ...(fillLabels(step.raw).flags.anyMethod ? { anyMethod: true as const } : {}),
          ...(step.alwaysRetype ? { alwaysRetype: true as const } : {}),
          ...at,
        };
      case 'scroll': {
        const direction = step.direction!;
        const until = step.until && replayUntil(step.until, authoredTarget(planLineBody(step.raw)));
        if (direction === 'left' || direction === 'right') {
          if (!until) throw new Error(`a ${direction} scroll needs an until target`);
          return { kind: 'scroll', direction, ...until, ...at };
        }
        return { kind: 'scroll', direction, ...until, ...at };
      }
      case 'back':
        return { kind: 'back', ...at };
      case 'dialog':
        return { kind: 'dialog', action: step.action!, ...at };
      case 'echo':
        return { kind: 'echo', input: step.input!, ...at };
      case 'draw':
        return {
          kind: 'draw',
          style: step.style!,
          target: exact(step.selector!),
          ...at,
        };
      case 'field': {
        const field = parseStep(planLineBody(step.raw));
        if (!field || 'refuse' in field || field.kind !== 'field')
          throw new Error('the stored field assertion is not canonical');
        return { ...field, ...at };
      }
      case 'check':
        return {
          kind: 'check',
          text: step.text ?? step.raw.replace(/^(?:[-*]\s*)?[✓✔]\s*/, ''),
          literal: literalCheck(step),
          ...(step.absent ? { absent: true as const } : {}),
          ...at,
        };
    }
  });
  return { slug, title: stored.header.plan, items, planHash: stored.header.planHash };
}

export async function runPlan(
  blocks: Block[],
  deps: WalkerDeps,
  preflightCalls: readonly JevCall[] = [],
  savedBlocks?: BlockStore,
  title?: string,
  requiredApp?: RequiredApp,
): Promise<WalkResult> {
  // A saved block presses its stored selector, which the plan's listed testID did not name.
  // Nothing seen on a screen a fixture may have filled is saved either.
  const store =
    deps.interaction?.mode === 'navigation-only' ||
    blocks.some((block) =>
      block.items.some((item) => item.kind === 'request-fault' && answersFromFixture(item.fault)),
    )
      ? undefined
      : savedBlocks;
  return measureTiming(deps.timing, deps.now, 'walk', async () => {
    const walking = withRowTiming(deps);
    const results: BlockResult[] = [];
    const steps: WalkRow[] = [];
    const written: string[] = [];
    let patchedAt: number | undefined;
    const typed = blocks.flatMap((b) =>
      b.items.flatMap((i) => (i.kind === 'fill' ? [fillText(i)] : [])),
    );
    const planTyped = typed.length;
    const privacy = deps.privacy ?? new ObservedPrivacy(typed);
    privacy.classify(typed);
    // Known before the walk like a typed value: the app may show the link's values on any screen after it.
    privacy.classify(
      blocks.flatMap((b) => b.items.flatMap((i) => (i.kind === 'link' ? linkValues(i.url) : []))),
    );
    privacy.classify(
      deps.login?.block?.items.flatMap((i) => (i.kind === 'fill' ? [fillText(i)] : [])) ?? [],
    );
    if (deps.login?.block) privacy.maskStoredIdentities(storedIdentities(deps.login.block));
    let recoveries = 0;
    const privateFills: number[] = [];
    const listedCause = () => privacy.listedCause(sequence.window ? 'window' : 'run');
    // A login replay before any plan pass opens the publishable window.
    const videoPublication = (): NonNullable<WalkResult['videoPublication']> =>
      currentInputs()?.hasInputs ||
      blocks.some((block) => block.items.some((item) => item.kind === 'fill')) ||
      typed.length > (sequence.window?.typed ?? planTyped)
        ? 'withheld-fill'
        : (sequence.window ? privacy.windowClean() : privacy.canScreenshot()) && !listedCause()
          ? 'eligible'
          : 'withheld-privacy';
    const videoPolicy = deps.videoPolicy ?? 'undeclared';
    const secretGate = (): boolean =>
      currentInputs()?.hasStrictInputs === true ||
      blocks.some((block) =>
        block.items.some(
          (item) =>
            item.kind === 'fill' && item.input !== undefined && item.sensitivity !== 'non-secret',
        ),
      );
    const nonStrictPublication = (): 'eligible' | 'withheld-secret' =>
      secretGate() || privacy.secretWindowLatched() ? 'withheld-secret' : 'eligible';
    const strictLatch = () => (sequence.window ? privacy.windowLatched() : privacy.latched());
    const videoCause = () =>
      videoPolicy === 'non-strict'
        ? privacy.secretWindowLatched()
          ? { ...privacy.secretWindowLatched()!, line: sequence.latch?.secretWindow?.line ?? 0 }
          : secretGate()
            ? { reason: 'runtime-input' as const, line: 0 }
            : undefined
        : videoPublication() === 'withheld-privacy'
          ? strictLatch()
            ? {
                ...strictLatch()!,
                line: sequence.window
                  ? (sequence.latch?.windowLine ?? sequence.latch?.line ?? 0)
                  : (sequence.latch?.line ?? 0),
              }
            : listedCause()
          : undefined;
    const calls = (): JevCall[] => [...preflightCalls, ...(deps.judge?.calls ?? [])];
    const sequence: WalkSequence = {
      observation: 0,
      publicationInterrupted: false,
      continuity: [],
      planPassed: false,
      launchWait: true,
    };
    recordMediaLatch(privacy, sequence, deps, 0);
    const storedChoices = new Map<Block, StoredBlock | undefined>();
    const storedChoice = (block: Block): StoredBlock | undefined => {
      if (store && !storedChoices.has(block)) storedChoices.set(block, storedFor(block, store));
      return storedChoices.get(block);
    };
    const walk = async (block: Block, opts?: WalkOptions, operations?: Map<number, number>) => {
      const laterBlocks = blocks.slice(
        blocks.findIndex((planned) => planned.slug === block.slug) + 1,
      );
      const outcome = await walkBlock(
        block,
        walking,
        steps.length,
        typed,
        privacy,
        sequence,
        {
          ...opts,
          origin: 'plan',
          nextBlockItem: () => {
            const next = laterBlocks.find((later) => later.items.length > 0);
            if (!next) return undefined;
            const saved = storedChoice(next);
            return (saved ? replayBlock(next, saved) : next).items[0];
          },
          laterTargets: laterBlocks.flatMap((later) =>
            later.items.flatMap((item) => {
              const target = recoveryTarget(item);
              return target ? [{ ...target, laterBlock: true }] : [];
            }),
          ),
        },
        operations,
      );
      recoveries += outcome.recoveries ?? 0;
      privateFills.push(...(outcome.privateFills ?? []));
      return outcome;
    };
    const path = (): LedgerPath =>
      patchedAt !== undefined
        ? `replay→walk@${patchedAt}`
        : results.length > 0 && results.every((r) => r.source === 'replayed')
          ? 'replay'
          : 'walk';
    // Saved after the last block, so an earlier block cannot keep a value a later fill made private.
    const pending: { index: number; block: Block; write: () => BlockResult }[] = [];
    // The slug stays the operational file name (blocksWritten); a display copy that hits is withheld whole.
    const display = (slug: string): string => {
      const values = privacy.privateSet('persisted');
      const origins = deps.login?.block ? [...blocks, deps.login.block] : blocks;
      const privateTitle = origins.some(
        (block) => block.slug === slug && matchPrivate(block.title, values, 'identifier').hit,
      );
      return privateTitle || matchPrivate(slug, values, 'identifier').hit ? MASK : slug;
    };
    const literals = planLiterals(deps.login?.block ? [...blocks, deps.login.block] : blocks);
    const unprotected = (value: string): boolean =>
      !matchPrivate(value, privacy.privateSet('persisted'), 'identifier').hit &&
      (!privacy.screensWithheld || literals.has(value));
    const promptWords = new Set([...literals].map(foldApostrophes));
    // A row with a selector and a dialog proof is a Tap on a system prompt; it follows the rule of its walk.
    const selectorKept = ({ id, text }: Selector, prompt: boolean): boolean => {
      const value = id ?? text ?? '';
      return (
        unprotected(value) ||
        (prompt &&
          !matchPrivate(value, privacy.privateSet('persisted'), 'identifier').hit &&
          promptWords.has(foldApostrophes(value)))
      );
    };
    const render = (reason: Reason): string => {
      // Late observations cannot rewrite closed Press explanations. Apply the declared input mask
      // when the run has a runtime input namespace, as the wire and receipt do.
      if (typeof reason === 'string' && isFixedPressRetryDetail(reason))
        return currentInputs()?.redactDeclared(reason, IOS_TAP_REFUSAL_WORDS) ?? reason;
      return renderForRun(reason, privacy);
    };
    // Before any block or result is written: an open process gap gets its last read, and what it proves replaces the
    // walk's own result. A cancelled run and a privacy refusal keep theirs.
    const settleProcess = async (outcome?: WalkOutcome): Promise<WalkOutcome | undefined> => {
      if (!deps.processGuard) return outcome;
      const standing = await deps.processGuard.settle();
      if (standing.state === 'same') return outcome;
      const changedAt = standing.line ?? blocks[0]?.items[0]?.line ?? 0;
      const from = Math.min(changedAt, standing.since ?? changedAt);
      for (let at = pending.length - 1; at >= 0; at--) {
        const { index, block } = pending[at];
        if (block.items.every((item) => item.line < from)) continue;
        pending.splice(at, 1);
        results[index] = {
          ...results[index],
          saved: false,
          unsavable: `line ${from}: the app's process was not proven to be the same from here on`,
        };
      }
      if (
        standing.state !== 'changed' ||
        standing.reported ||
        outcome?.refusal?.code === 'PRIVATE_INPUT_CAPTURE_UNKNOWN'
      )
        return outcome;
      const next = blocks
        .flatMap((block) => block.items)
        .find((item) => item.line > changedAt && item.kind !== 'wait' && item.kind !== 'check');
      const failure = androidProcessFailure(
        standing,
        changedAt,
        next?.kind === 'app-restart' ? RESTART_MOVE_SUGGESTION : undefined,
      );
      const index =
        blocks.filter((block) => (block.items[0]?.line ?? Infinity) <= changedAt).length - 1;
      const { key, source } = results[index] ?? { key: 'app-process', source: 'discovered' };
      const block: BlockResult = { key, outcome: 'fail', source };
      if (results[index]) results[index] = block;
      return { block, rows: [], failure };
    };
    const finish = async (walked?: WalkOutcome): Promise<WalkResult> => {
      throwIfInputPrivacyRefused();
      const outcome = deps.cancelled?.() ? walked : await settleProcess(walked);
      if (!deps.cancelled?.()) {
        cancellationSignal();
        for (const { index, write } of pending.splice(0)) results[index] = write();
        await deps.finishToastReads?.();
      }
      const snapshotInterrupted = deps.publicationInterrupted?.() === true;
      const continuityEvents: ContinuityEvent[] = [];
      let continuityEventsDropped =
        (sequence.continuityEventsDropped ?? 0) + (deps.continuityEventsDropped?.() ?? 0);
      for (const event of [
        ...(sequence.continuity ?? []),
        ...(deps.continuityEvents?.() ?? []),
      ].sort((a, b) => a.atMs - b.atMs))
        continuityEventsDropped += appendContinuityEvent(continuityEvents, event);
      const ledger: WalkResult = {
        ...buildLedger(
          results.map((result) => ({ ...result, key: display(result.key) })),
          steps.map(({ selector, reason, ...row }) => ({
            ...row,
            block: display(row.block),
            text: projectPlanLine(row.text, privacy.privateSet()).text,
            ...(reason !== undefined ? { reason: render(reason) } : {}),
            ...(selector && selectorKept(selector, row.dialog !== undefined) ? { selector } : {}),
          })),
          outcome?.failure
            ? {
                ...outcome.failure,
                seen: render(outcome.failure.seen),
              }
            : undefined,
          calls(),
          path(),
          recoveries,
        ),
        ...(sequence.optInDeclines?.length ? { declinedOptIns: sequence.optInDeclines } : {}),
        videoPublication: videoPublication(),
        videoPolicy,
        nonStrictPublication: nonStrictPublication(),
        ...(currentInputs()?.hasStrictInputs ? { strictInputs: true as const } : {}),
        ...(privacy.learnedPrivate ? { privateHistory: true as const } : {}),
        ...(privacy.hasListed ? { listed: privacy.listedSummary()! } : {}),
        ...(sequence.screenshots || videoCause()
          ? {
              mediaWithheld: {
                ...(sequence.screenshots
                  ? {
                      screenshots: {
                        ...sequence.screenshots.cause,
                        line: sequence.screenshots.line,
                        count: sequence.screenshots.count,
                      },
                    }
                  : {}),
                ...(videoCause() ? { video: videoCause()! } : {}),
              },
            }
          : {}),
        ...(sequence.window ? { publishFromMs: sequence.window.fromMs } : {}),
        publicationInterrupted: sequence.publicationInterrupted || snapshotInterrupted,
        continuityEvents,
        continuityEventsDropped,
      };
      if (ledger.mediaWithheld?.video) {
        try {
          const { line, ...cause } = ledger.mediaWithheld.video;
          deps.mediaWithheld?.({ kind: 'media-withheld', scope: 'video', cause, line });
        } catch {
          // Diagnostics cannot change the walk.
        }
      }
      if (store) ledger.blocksWritten = written;
      // A saved recipe runs against the real app, so a mocked pass never becomes one.
      if (ledger.verdict === 'PASS' && !outcome?.refusal && !deps.cancelled?.() && !isMockWalk())
        ledger.recipe = privateFills.length
          ? { unsavable: `line ${Math.min(...privateFills)}: fills a private input` }
          : recipeMarkdown(title, blocks, privacy.privateSet('persisted'), requiredApp);
      const refusal = outcome?.refusal ?? (ledger.verdict === 'REFUSED' ? ledger : undefined);
      const captureUnknown =
        sequence.captureUnknown ||
        refusal?.code === 'PRIVATE_INPUT_CAPTURE_UNKNOWN' ||
        refusal?.code === 'NATIVE_SNAPSHOT_INCOMPLETE';
      const { nonStrictPublication: _nonStrict, ...withoutNonStrict } = ledger;
      const publication = captureUnknown
        ? { ...withoutNonStrict, videoPublication: 'unknown' as const }
        : ledger;
      return refusal
        ? {
            ...publication,
            code: refusal.code,
            // The CLI prints the code before this message, and a JevError's message starts with it. The cut waits until
            // here because a step that a refused login interrupts reports the whole message as its reason.
            message: privacy.redactListed(
              refusal.code.startsWith('JEV_')
                ? refusal.message.replace(`${refusal.code}: `, '')
                : refusal.message,
            ),
            ...(refusal.remedy ? { remedy: refusal.remedy } : {}),
            ...(outcome?.pressEvidence ? { pressEvidence: outcome.pressEvidence } : {}),
            ...(refusal.refusedPlanLine === publication.failure?.step &&
            refusal.refusedPlanLine !== undefined
              ? {
                  refusedPlanLine: refusal.refusedPlanLine,
                  ...(refusal.refusedLineSent ? { refusedLineSent: true as const } : {}),
                }
              : {}),
            verdict: 'REFUSED',
          }
        : publication;
    };
    const withPrivateFills = (result: BlockResult, lines: number[] = []): BlockResult =>
      lines.length
        ? {
            ...result,
            saved: false,
            unsavable: `line ${Math.min(...lines)}: fills a private input`,
          }
        : result;
    const save = (
      block: Block,
      rows: WalkRow[],
      source: BlockResult['source'],
      store: BlockStore,
      privateFills: number[] = [],
    ): BlockResult => {
      pending.push({
        index: results.length,
        block,
        write: () => write(block, rows, source, store, privateFills),
      });
      return { key: block.slug, outcome: 'pass', source };
    };
    const write = (
      block: Block,
      rows: WalkRow[],
      source: BlockResult['source'],
      store: BlockStore,
      privateFills: number[],
    ): BlockResult => {
      const result = withPrivateFills({ key: block.slug, outcome: 'pass', source }, privateFills);
      if (result.saved === false) return result;
      const sent = block.items.at(-1);
      const following = blocks.slice(blocks.indexOf(block) + 1).find(({ items }) => items.length);
      if (
        (sent?.kind === 'press' || sent?.kind === 'dialog') &&
        following?.items[0].kind === 'app-restart'
      )
        return {
          ...result,
          saved: false,
          unsavable: `line ${sent.line}: only the restart line after this block judges this step`,
        };
      if (steps.some((row) => row.reactCoverage === 'lost'))
        return { ...result, saved: false, unsavable: 'React coverage was lost during the walk' };
      const serialized = serializeBlock(
        block,
        rows,
        store,
        privacy.privateSet('persisted'),
        privacy.policyWithheld,
      );
      if ('unsavable' in serialized)
        return { ...result, saved: false, unsavable: serialized.unsavable };
      try {
        cancellationSignal();
        if (deps.cancelled?.()) throw new QaDispatchError('RUN_CANCELLED');
        if (writeBlock(store.appRoot, block.slug, serialized.yaml, store.scope) === 'written')
          written.push(block.slug);
      } catch (error) {
        if (isAbort(error)) throw error;
        return {
          ...result,
          saved: false,
          unsavable: privacy.redact(error instanceof Error ? error.message : String(error)),
        };
      }
      return result;
    };
    for (const block of blocks) {
      const stored = storedChoice(block);
      if (store && stored) {
        const operations = new Map<number, number>();
        const replaying = replayBlock(block, stored);
        privacy.maskStoredIdentities(storedIdentities(replaying));
        const replayed = await walk(replaying, { mode: 'replay' }, operations);
        steps.push(...replayed.rows);
        if (!replayed.failure) {
          results.push(
            withPrivateFills(
              { key: block.slug, outcome: 'pass', source: 'replayed' },
              replayed.privateFills,
            ),
          );
          continue;
        }
        if (replayed.miss === undefined) {
          results.push({ ...replayed.block, source: 'replayed' });
          return finish(replayed);
        }
        const k = replayed.miss;
        patchedAt ??= k;
        // A re-walk after a replay miss is not a launch; only the allowance its own line handed on stays.
        if (typeof sequence.launchWait !== 'object') sequence.launchWait = false;
        const rewalked = await walk(block, { fromLine: k }, operations);
        steps.push(...rewalked.rows);
        if (rewalked.failure) {
          results.push({ ...rewalked.block, source: 'patched' });
          return finish(rewalked);
        }
        results.push(
          save(block, [...replayed.rows, ...rewalked.rows], 'patched', store, [
            ...(replayed.privateFills ?? []).filter((line) => line < k),
            ...(rewalked.privateFills ?? []),
          ]),
        );
        continue;
      }
      const outcome = await walk(block);
      steps.push(...outcome.rows);
      if (outcome.failure) {
        results.push(outcome.block);
        return finish(outcome);
      }
      results.push(
        store
          ? save(block, outcome.rows, 'discovered', store, outcome.privateFills)
          : outcome.block,
      );
    }
    return finish();
  });
}

function withRowTiming(deps: WalkerDeps): WalkerDeps {
  const observe = deps.timing;
  if (!observe) return deps;
  const timer = createRowTimer(deps.now());
  let jevCalls = deps.judge?.calls.length ?? 0;
  let jevElapsed = deps.judge?.elapsedMs ?? 0;
  return {
    ...deps,
    timing: (event) => {
      try {
        timer.observe(event);
      } catch (error) {
        if (isAbort(error)) throw error;
        // Row timing is passive and cannot change an operation's outcome.
      }
      observe(event);
    },
    // Action adapters use the session observer; returned settle facts enter the row only here.
    rowSettle: (event) => timer.observe(event),
    rowTiming: (t) => {
      const calls = deps.judge?.calls ?? [];
      const elapsed = deps.judge?.elapsedMs;
      const jevMs =
        elapsed === undefined
          ? calls.slice(jevCalls).reduce((sum, call) => sum + call.ms, 0)
          : elapsed - jevElapsed;
      jevCalls = calls.length;
      jevElapsed = elapsed ?? 0;
      return timer.take(t, jevMs);
    },
  };
}
