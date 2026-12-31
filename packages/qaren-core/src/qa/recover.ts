import type { Item, Target } from './plan.js';
import {
  ancestorsOf,
  appAlertInFront,
  associatedHostOf,
  behindPresentedModal,
  elementFrame,
  hostAssociationIdentity,
  insideAlert,
  isWindow,
  modalCoverDiagnostic,
  type ModalCoverDiagnostic,
  labelledFrameHostOf,
  type Element,
  type Screen,
} from './screen.js';
import {
  hostPath,
  MODAL_HOST_TYPES,
  sameFrame,
  type HostAssociationDiagnostic,
} from './host-association.js';
import { concealsScreen } from './privacy.js';
import { reactOnlyTarget, targetOnScreen } from './resolve.js';
import type { Reason } from './untrusted.js';
import type { UncertainReason } from '../domain/qa-dispatch.js';
import type { LedgerFailure, RefusalCause } from './ledger.js';
import type { ActResult } from './walker.js';
import { IOS_OWNER_PROMPT_REFUSAL } from './physical-read-only.js';

export interface LoginMarker {
  id?: string;
  text?: string;
}

// What the planned press was dispatched from; an absent field is unknown.
export interface PressRecord {
  // The normalised label of the tapped control.
  label?: string;
  // The identities of the dispatch capture's proven controls.
  controls?: string[];
}

export interface RecoveryTarget extends Target {
  // The plan step this target comes from; a placeholder current target has neither.
  line?: number;
  kind?: Item['kind'];
  // From a later block: it always vetoes by presence, even on a sole-decline screen.
  laterBlock?: boolean;
  // The current target follows a passed planned press, so the screen in front is the plan's own.
  afterPlannedPress?: boolean;
  // The plan's own wording of a replayed step whose target is its stored selector.
  declared?: Target;
  // Current target only: the passed planned press's dispatch record.
  pressRecord?: PressRecord;
  // Current target only: opt-in signatures recovery declined earlier in this run.
  declinedOptIns?: ReadonlySet<string>;
}

export type InterruptionScreenClass = 'permission-opt-in';

// A permission opt-in declined although it followed the plan's own tap.
export interface OptInDecision {
  signature: string;
  accept: string;
  // Declined by the named exception to the previous-plan-press veto, not by the ordinary rule.
  afterPlannedPress: boolean;
}

export type LoginReplay =
  | 'pass'
  | 'fail'
  // suggestion: the nested login failure's own fixed plan edit, when it has one the outer failure can carry.
  | {
      fail: Reason;
      subreason?: UncertainReason;
      suggestion?: string;
      cause?: LedgerFailure['cause'];
    }
  | RecoveryRefusal;

// subreason, cause: the typed reason of a drawing the saved login block refused.
type RecoveryRefusal = { refuse: RefusalCause } & Pick<LedgerFailure, 'subreason' | 'cause'>;

export interface RecoverDeps {
  // A physical iPhone, or navigation-only mode on a simulator: recovery only reads, and a system prompt
  // is left for a person to answer.
  readOnly?: boolean;
  dialog(): Promise<ActResult>;
  hideDevMenu(): Promise<ActResult>;
  replayLogin?(): Promise<LoginReplay>;
  dismiss?(label: string, optIn?: OptInDecision): Promise<LoginReplay>;
  interruptionDiagnostic?(record: InterruptionDiagnostic): void;
}

export type Recovery =
  | {
      handled: 'dialog' | 'dev-menu' | 'dev-fab' | 'login' | 'interruption';
      label?: string;
      screenClass?: InterruptionScreenClass;
    }
  // repeatedOptIn: the decline label of an opt-in that returned after recovery declined it.
  | {
      fail: Reason;
      repeatedOptIn?: string;
      subreason?: UncertainReason;
      suggestion?: string;
      cause?: LedgerFailure['cause'];
    }
  | RecoveryRefusal;

// Deterministic, in this order; undefined means nothing applies and the original failure stands.
export async function recover(
  screen: Screen,
  deps: RecoverDeps,
  marker?: LoginMarker,
  planTargets: readonly RecoveryTarget[] = [],
  proof?: InterruptionProof,
): Promise<Recovery | undefined> {
  // Recovery's answers are all taps, keyboard input or a login replay; a phone gets none of them.
  if (deps.readOnly)
    return screen.front === 'dialog' ? { refuse: { ...IOS_OWNER_PROMPT_REFUSAL } } : undefined;
  if (screen.front === 'dialog') {
    const acted = await deps.dialog();
    return acted.ok && acted.proven && acted.executed !== false
      ? { handled: 'dialog' }
      : {
          fail: `the system dialog in front could not be handled: ${acted.error ?? 'not proven'}`,
        };
  }
  if (screen.front === 'dev-menu' || screen.front === 'dev-fab') {
    const hidden = await deps.hideDevMenu();
    return hidden.ok && hidden.executed !== false
      ? { handled: screen.front }
      : { fail: `the dev menu in front could not be hidden: ${hidden.error ?? 'not dispatched'}` };
  }
  if (screen.front === 'app' && deps.dismiss) {
    const candidate = dismissCandidate(screen, planTargets, deps.interruptionDiagnostic, proof);
    if (candidate && 'refuse' in candidate) return candidate;
    if (candidate && 'repeated' in candidate)
      return { fail: OPT_IN_ASKED_AGAIN, repeatedOptIn: candidate.repeated };
    if (candidate) {
      const dismissed = await deps.dismiss(candidate.label, optInDecision(screen, candidate));
      if (dismissed === 'pass')
        return {
          handled: 'interruption',
          label: candidate.label,
          ...(candidate.screenClass ? { screenClass: candidate.screenClass } : {}),
        };
      return dismissed === 'fail' ? { fail: 'the app interruption did not disappear' } : dismissed;
    }
  }
  if (!deps.replayLogin || !marker || !loginWall(screen, marker)) return undefined;
  const replayed = await deps.replayLogin();
  if (replayed === 'pass') return { handled: 'login' };
  return replayed === 'fail' ? { fail: 'the login block did not pass' } : replayed;
}

const DECLINE_LABELS = new Set([
  'Close',
  'Not now',
  'Not Now',
  'Maybe later',
  'Later',
  'Skip',
  'No thanks',
  'Dismiss',
  'Cancel',
  "Don't allow",
  'Don’t allow',
  "Don't Allow",
  'Don’t Allow',
]);
// Declines that leave a permission or opt-in unanswered rather than closing a screen.
const SOFT_DECLINES = new Set(
  [...DECLINE_LABELS].filter((label) => !['Close', 'Dismiss', 'Cancel'].includes(label)),
);
const PERMISSION_ACCEPT = /^(?:(?:allow|enable|turn on)\b|yes\b.*\bnotif|notify me\b)/iu;
const ACCEPT_ALL = new Set(['allow all', 'accept all', 'agree to all', 'enable all']);
const NEGATION = /\b(?:not|no|off|stop|never|don['’]t|disable)\b/iu;
// Control labels that are QaReN's fixed words, so naming one discloses nothing from the app.
export const FIXED_CONTROL_WORDS: ReadonlySet<string> = new Set([
  ...DECLINE_LABELS,
  'Allow',
  'Enable',
  'Turn on',
]);

export function isDeclineLabel(label: string | undefined): label is string {
  return label !== undefined && DECLINE_LABELS.has(label);
}

export type InterruptionProof = 'covered-target' | 'surface' | 'absent-surface';

export const OPT_IN_ASKED_AGAIN =
  'the app asked again after recovery declined this permission opt-in; nothing was tapped';

// The decline label of an opt-in on screen whose signature recovery already declined in this run.
export function returnedOptIn(
  screen: Screen,
  declinedOptIns: ReadonlySet<string> | undefined,
): string | undefined {
  if (!declinedOptIns?.size || screen.front !== 'app' || !completeCapture(screen)) return undefined;
  const shape = optInShape(screen);
  return shape && declinedOptIns.has(shape.signature) ? shape.decline.label : undefined;
}

// A later step naming the decline keeps it for that step, even when presence was exempt.
function laterDeclineOwner(decline: Element, planTargets: readonly RecoveryTarget[]): number {
  const label = decline.label!.toLowerCase();
  return planTargets.findIndex(
    (target, index) =>
      index > 0 &&
      (matchesTarget(decline, target) ||
        (target.exact !== 'id' && target.quoted?.toLowerCase() === label)),
  );
}

export const INTERRUPTION_VETOES = [
  'front',
  'coverage',
  'current-target',
  'uncovered-target',
  'later-target',
  'previous-plan-press',
  'no-candidate',
] as const;

export interface InterruptionDiagnostic {
  veto: (typeof INTERRUPTION_VETOES)[number];
  optInWithheld?: OptInWithheld;
  targetIndex?: number;
  // Which later-target check vetoed: the target is on screen, or it names the decline control itself.
  provenance?: 'presence' | 'ownership';
  soleDecline: boolean;
  exactDeclineCount: number;
  // Why the control count was or was not proven, for the sole-decline and opt-in classes.
  controls: ControlEvidence;
  elements: Array<{
    index: number;
    failed:
      | 'offscreen'
      | 'not-hittable'
      | 'disabled'
      | 'press-not-supported'
      | 'not-visible'
      | 'secure'
      | 'target-ancestor'
      | 'app-alert';
    association?: HostAssociationDiagnostic['identity'];
  }>;
  // Why the capture did or did not prove a presented modal over the target, with counts.
  cover?: ModalCoverDiagnostic;
  // The app's own alert or sheet is in front, which only a plan step answers.
  appAlert?: true;
}

export function dismissCandidate(
  screen: Screen,
  planTargets: readonly RecoveryTarget[],
  diagnostic?: (record: InterruptionDiagnostic) => void,
  proof?: InterruptionProof,
):
  | { label: string; screenClass?: InterruptionScreenClass; optIn?: OptInDecision }
  | { refuse: { code: string; message: string } }
  | { repeated: string }
  | undefined {
  const sole = soleDecline(screen);
  const rejected = (
    veto: InterruptionDiagnostic['veto'],
    targetIndex?: number,
    elements: InterruptionDiagnostic['elements'] = [],
    provenance?: InterruptionDiagnostic['provenance'],
    optInWithheld?: OptInWithheld,
  ) => {
    try {
      const cover = modalCoverDiagnostic(screen);
      diagnostic?.({
        veto,
        ...(optInWithheld ? { optInWithheld } : {}),
        ...(targetIndex === undefined ? {} : { targetIndex }),
        ...(provenance ? { provenance } : {}),
        soleDecline: sole,
        exactDeclineCount: screen.elements.filter(
          (e) => e.label !== undefined && DECLINE_LABELS.has(e.label),
        ).length,
        controls: controlEvidence(screen).evidence,
        elements,
        ...(cover ? { cover } : {}),
        ...(appAlertInFront(screen) ? { appAlert: true as const } : {}),
      });
    } catch {
      /* Diagnostics cannot change recovery. */
    }
    return undefined;
  };
  if (screen.front !== 'app') return rejected('front');
  if (!completeCapture(screen)) return rejected('coverage');
  if (!planTargets.length) return rejected('current-target', 0);
  if (proof === 'covered-target' && !targetBehindInterruption(screen, planTargets[0]))
    return rejected('uncovered-target', 0);
  const targetIndex = planTargets.findIndex(
    (target, index) =>
      // findIndex reaches a later target only once the current one is absent; with nothing but
      // the decline to act on, a later same-block press or fill matching this screen is a coincidence.
      !(
        index > 0 &&
        sole &&
        !target.laterBlock &&
        target.quoted !== undefined &&
        (target.kind === 'press' || target.kind === 'fill')
      ) && targetOnScreen(screen, target),
  );
  if (targetIndex !== -1) {
    if (targetIndex === 0) return rejected('current-target', 0);
    const target = planTargets[targetIndex];
    const ownsDecline = screen.elements.some(
      (e) =>
        !e.offscreen &&
        e.semantic?.press === 'supported' &&
        e.label !== undefined &&
        DECLINE_LABELS.has(e.label) &&
        (matchesTarget(e, target) ||
          (target.exact !== 'id' && target.quoted?.toLowerCase() === e.label.toLowerCase())),
    );
    return rejected('later-target', targetIndex, [], ownsDecline ? 'ownership' : 'presence');
  }
  const failedPredicate = (
    e: Element,
  ): InterruptionDiagnostic['elements'][number]['failed'] | undefined => {
    // Any button of the app's own alert or sheet closes it with the app's own effect: only the plan answers it.
    if (insideAlert(e)) return 'app-alert';
    if (e.offscreen) return 'offscreen';
    if (!e.hittable) return 'not-hittable';
    if (e.disabled || e.semantic?.disabled === true) return 'disabled';
    if (e.semantic?.press !== 'supported') return 'press-not-supported';
    if (e.semantic.visibility !== 'visible') return 'not-visible';
    if (e.secure) return 'secure';
    if (
      matchesTarget(e, planTargets[0]) ||
      ancestorsOf(e).some((ancestor) =>
        planTargets.some((target) => matchesTarget(ancestor, target)),
      ) ||
      hasPlannedReactAncestor(screen, e, planTargets)
    )
      return 'target-ancestor';
    return undefined;
  };
  const acceptAll = screen.elements.some(
    (e) =>
      !e.offscreen &&
      e.semantic?.press === 'supported' &&
      ACCEPT_ALL.has(e.label?.toLowerCase() ?? ''),
  );
  const candidates = screen.elements.filter(
    (e) => e.label !== undefined && DECLINE_LABELS.has(e.label) && failedPredicate(e) === undefined,
  );
  const only = candidates.length === 1 ? candidates[0] : undefined;
  // The strict exception has normalized vocabulary; ordinary dismissal keeps its raw-label gate.
  const shape = optInShape(screen);
  const optIn = shape && failedPredicate(shape.decline) === undefined ? shape : undefined;
  if (optIn && planTargets[0].declinedOptIns?.has(optIn.signature))
    return { repeated: optIn.decline.label! };
  if ((candidates.length || optIn) && planTargets[0].afterPlannedPress) {
    const withheld = optIn
      ? optInAfterPlannedPress(screen, planTargets, optIn)
      : provenControls(screen) === undefined
        ? 'controls-unproven'
        : 'not-an-opt-in';
    if (!optIn || withheld) return rejected('previous-plan-press', 0, [], undefined, withheld);
    const ownerIndex = laterDeclineOwner(optIn.decline, planTargets);
    if (ownerIndex !== -1) return rejected('later-target', ownerIndex, [], 'ownership');
    return {
      label: optIn.decline.label!,
      screenClass: 'permission-opt-in',
      optIn: { signature: optIn.signature, accept: optIn.accept.label!, afterPlannedPress: true },
    };
  }
  const screenClass = only && optInShaped(screen) === only ? 'permission-opt-in' : undefined;
  if (acceptAll) return rejected('no-candidate');
  if (candidates.length > 1)
    return {
      refuse: {
        code: 'INTERRUPTION_AMBIGUOUS',
        message: 'several decline controls are visible; nothing was tapped',
      },
    };
  if (candidates.length === 1) {
    const plannedIndex = laterDeclineOwner(candidates[0], planTargets);
    if (plannedIndex !== -1) return rejected('later-target', plannedIndex, [], 'ownership');
    if (
      !sole &&
      !screenClass &&
      (proof === 'surface' ||
        (proof === 'absent-surface' &&
          (!SOFT_DECLINES.has(candidates[0].label!) ||
            screen.reactHostEvidence?.complete !== true ||
            screen.fillGapCount !== 0 ||
            screen.elements.some(
              (e) =>
                !behindPresentedModal(screen, e) &&
                !e.semantic?.nativePresence?.structural &&
                (e.kind === 'input' ||
                  e.semantic?.fill === 'supported' ||
                  e.semantic?.fill === 'unknown'),
            )) &&
          !targetOnScreen(screen, planTargets[0], undefined, true)))
    )
      return rejected('uncovered-target', 0);
    return { label: candidates[0].label!, ...(screenClass ? { screenClass } : {}) };
  }
  return rejected(
    'no-candidate',
    undefined,
    screen.elements.flatMap((e, index) => {
      if (e.label === undefined || !DECLINE_LABELS.has(e.label)) return [];
      const failed = failedPredicate(e)!;
      const association = failed === 'press-not-supported' ? hostAssociationIdentity(e) : undefined;
      return [{ index, failed, ...(association ? { association } : {}) }];
    }),
  );
}

const CONTROL_KINDS = new Set<Element['kind']>(['button', 'input', 'switch', 'link', 'cell']);

// Value-free facts behind the control count, so a refused classification names its cause.
export interface ControlEvidence {
  evidenceGap: boolean;
  pressGaps: number;
  fillGaps: number;
  unknownPress: number;
  unknownFill: number;
  // Present only when the count is proven.
  controls?: number;
}

const windowOf = (e: Element): Element | undefined => ancestorsOf(e).find(isWindow);
const disabledState = (e: Element): boolean => Boolean(e.disabled) || e.semantic?.disabled === true;

// A window behind the front one can repeat the front window's controls in the same place.
const backCopy = (e: Element, controls: readonly Element[]): boolean => {
  if (e.semantic?.visibility === 'visible' || e.label === undefined) return false;
  const frame = elementFrame(e);
  return controls.some((twin) => {
    const twinFrame = elementFrame(twin);
    return (
      twin !== e &&
      twin.semantic?.visibility === 'visible' &&
      twin.kind === e.kind &&
      twin.label === e.label &&
      // A different test ID or enabled state is a different control, never a copy.
      (e.testID === undefined || e.testID === twin.testID) &&
      disabledState(e) === disabledState(twin) &&
      windowOf(twin) !== windowOf(e) &&
      frame !== undefined &&
      twinFrame !== undefined &&
      frame.x === twinFrame.x &&
      frame.y === twinFrame.y &&
      frame.width === twinFrame.width &&
      frame.height === twinFrame.height
    );
  });
};

export function controlEvidence(screen: Screen): {
  controls?: Element[];
  evidence: ControlEvidence;
} {
  const live = screen.elements.filter(
    (e) => !e.offscreen && !e.semantic?.nativePresence?.structural,
  );
  const evidence: ControlEvidence = {
    evidenceGap: screen.pressEvidenceGap !== undefined,
    pressGaps: screen.pressGapCount ?? 0,
    fillGaps: screen.fillGapCount ?? 0,
    unknownPress: live.filter((e) => e.semantic?.press === 'unknown').length,
    unknownFill: live.filter((e) => e.semantic?.fill === 'unknown').length,
  };
  if (
    evidence.evidenceGap ||
    evidence.pressGaps > 0 ||
    evidence.fillGaps > 0 ||
    evidence.unknownPress > 0 ||
    evidence.unknownFill > 0
  )
    return { evidence };
  const all = live.filter(
    (e) =>
      CONTROL_KINDS.has(e.kind) ||
      e.semantic?.press === 'supported' ||
      e.semantic?.fill === 'supported',
  );
  const controls = all.filter((e) => !backCopy(e, all));
  return { controls, evidence: { ...evidence, controls: controls.length } };
}

// On-screen controls in any state; undefined when press or fill evidence cannot prove the count.
const provenControls = (screen: Screen): Element[] | undefined => controlEvidence(screen).controls;

// Exactly one on-screen control, in any state, and it carries a decline label.
export function soleDecline(screen: Screen): boolean {
  const controls = provenControls(screen);
  return (
    controls?.length === 1 &&
    controls[0].label !== undefined &&
    DECLINE_LABELS.has(controls[0].label)
  );
}

// A covered step may seek recovery only when its target is proven behind the presented modal,
// never when it is merely absent, so a screen's own Cancel is not pressed for a missing target.
export function targetBehindInterruption(screen: Screen, target: Target): boolean {
  const element = reactOnlyTarget(target, screen);
  return element !== undefined && behindPresentedModal(screen, element);
}

// Exactly two proven controls and no input: a soft decline, returned, and a permission accept.
export function optInShaped(screen: Screen): Element | undefined {
  const controls = provenControls(screen);
  if (controls?.length !== 2) return undefined;
  const decline = controls.find((e) => e.label !== undefined && SOFT_DECLINES.has(e.label));
  const accept = controls.find((e) => e !== decline);
  return decline &&
    accept &&
    controls.every((e) => e.kind !== 'input' && e.semantic?.fill !== 'supported') &&
    // The accept is evidence only when it is proven visible and pressable.
    accept.semantic?.press === 'supported' &&
    accept.semantic.visibility === 'visible' &&
    PERMISSION_ACCEPT.test(accept.label ?? '') &&
    !NEGATION.test(accept.label ?? '') &&
    !ACCEPT_ALL.has(accept.label?.toLowerCase() ?? '')
    ? decline
    : undefined;
}

const OPT_IN_DECLINES = new Set([
  'skip',
  'not now',
  'later',
  'maybe later',
  'no thanks',
  "don't allow",
]);
const OPT_IN_ACCEPT_HEADS = ['allow', 'enable', 'turn on'];
const OPT_IN_FILLERS = new Set(['access', 'to', 'my', 'the', 'push']);
const PERMISSION_SUBJECTS = [
  'face id',
  'touch id',
  'notifications',
  'notification',
  'notify',
  'location',
  'camera',
  'microphone',
  'photos',
  'contacts',
  'calendar',
  'bluetooth',
  'biometrics',
  'biometric',
];
const CONSENT_WORDS = [
  'agree',
  'accept',
  'consent',
  'terms',
  'privacy',
  'policy',
  'policies',
  'cookie',
  'cookies',
  'partner',
  'partners',
  'companies',
  'third',
  'analytics',
  'tracking',
  'marketing',
  'advertising',
  'ads',
  'share',
  'sharing',
];
const wholeWords = (words: readonly string[]): RegExp =>
  new RegExp(`(?:^|[^\\p{L}\\p{N}])(${words.join('|')})(?![\\p{L}\\p{N}])`, 'u');
const SUBJECT_WORD = wholeWords(PERMISSION_SUBJECTS);
const CONSENT_WORD = wholeWords(CONSENT_WORDS);

export function normaliseLabel(text: string): string {
  return text
    .replace(/[‘’]/gu, "'")
    .toLowerCase()
    .trim()
    .replace(/\s+/gu, ' ');
}

// A closed accept form and the permission subject its label names; bare is a head word alone.
function acceptForm(label: string): { subject?: string; bare: boolean } | undefined {
  const text = normaliseLabel(label);
  if (text === 'notify me' || text === 'yes, notify me') return { subject: 'notify', bare: false };
  const head = OPT_IN_ACCEPT_HEADS.find((word) => text === word || text.startsWith(`${word} `));
  if (!head) return undefined;
  const words = text.slice(head.length).split(' ').filter(Boolean);
  let subject: string | undefined;
  for (let i = 0; i < words.length; i += 1) {
    const pair = `${words[i]} ${words[i + 1]}`;
    if (i + 1 < words.length && PERMISSION_SUBJECTS.includes(pair)) {
      subject ??= pair;
      i += 1;
    } else if (PERMISSION_SUBJECTS.includes(words[i])) subject ??= words[i];
    else if (!OPT_IN_FILLERS.has(words[i])) return undefined;
  }
  return { ...(subject ? { subject } : {}), bare: words.length === 0 };
}

const declinesOptIn = (label: string): boolean => OPT_IN_DECLINES.has(normaliseLabel(label));

const controlIdentity = (e: Element): string | undefined =>
  e.testID
    ? JSON.stringify([e.kind, 'id', e.testID])
    : e.label !== undefined
      ? JSON.stringify([e.kind, 'label', normaliseLabel(e.label)])
      : undefined;

export function pressRecord(screen: Screen | undefined, tapped: Element | undefined): PressRecord {
  const label = tapped?.label === undefined ? undefined : normaliseLabel(tapped.label);
  // Identity is independent of press capability: ordinary captures can enumerate elements even
  // when the ability to press every host is unproven. Include offscreen and React-only identities.
  const known =
    screen &&
    completeCapture(screen) &&
    screen.elements.every((e) => !CONTROL_KINDS.has(e.kind) || controlIdentity(e) !== undefined);
  const controls = known
    ? screen.elements.flatMap((e) => {
        const identity = controlIdentity(e);
        return identity === undefined ? [] : [identity];
      })
    : undefined;
  return {
    ...(label ? { label } : {}),
    ...(label && controls ? { controls } : {}),
  };
}

interface OptInShape {
  decline: Element;
  accept: Element;
  signature: string;
}

// Exactly two proven buttons, a closed-vocabulary decline and accept, and a named permission subject.
function optInShape(screen: Screen): OptInShape | undefined {
  const controls = provenControls(screen);
  if (controls?.length !== 2) return undefined;
  if (
    !controls.every(
      (e) =>
        e.kind === 'button' &&
        e.label !== undefined &&
        e.hittable &&
        !e.secure &&
        !disabledState(e) &&
        e.semantic?.visibility === 'visible' &&
        e.semantic.press === 'supported' &&
        e.semantic.fill !== 'supported',
    )
  )
    return undefined;
  const decline = controls.find((e) => declinesOptIn(e.label!));
  const accept = controls.find((e) => e !== decline);
  const form = accept ? acceptForm(accept.label!) : undefined;
  if (!decline || !accept || !form) return undefined;
  const subject =
    form.subject ??
    (form.bare
      ? screen.visibleText.map((text) => SUBJECT_WORD.exec(normaliseLabel(text))?.[1]).find(Boolean)
      : undefined);
  if (!subject) return undefined;
  return {
    decline,
    accept,
    signature: JSON.stringify([
      normaliseLabel(decline.label!),
      normaliseLabel(accept.label!),
      subject,
    ]),
  };
}

// The opt-in a decline answers: the exception's decision, else a strictly shaped one the ordinary rule declines.
export function optInDecision(
  screen: Screen,
  candidate: { label: string; optIn?: OptInDecision },
): OptInDecision | undefined {
  if (candidate.optIn) return candidate.optIn;
  const shape = optInShape(screen);
  return shape?.decline.label === candidate.label
    ? { signature: shape.signature, accept: shape.accept.label!, afterPlannedPress: false }
    : undefined;
}

export type OptInWithheld =
  | 'private-or-unreadable-text'
  | 'consent-wording'
  | 'plan-names-control'
  | 'react-control-in-front'
  | 'tap-record-unknown'
  | 'tap-was-answer'
  | 'same-control-before-tap'
  | 'controls-unproven'
  | 'not-an-opt-in';

// The named exception to the previous-plan-press veto; undefined permits the strict shape.
function optInAfterPlannedPress(
  screen: Screen,
  planTargets: readonly RecoveryTarget[],
  optIn: OptInShape,
): OptInWithheld | undefined {
  if (
    concealsScreen(screen) ||
    screen.elements.some((e) => e.kind === 'text' && e.label === undefined && e.value === undefined)
  )
    return 'private-or-unreadable-text';
  const text = [
    ...screen.visibleText,
    ...(screen.labelText ?? []),
    ...(screen.unresolvedText ?? []),
    ...screen.elements.flatMap((e) => [
      ...(e.label === undefined ? [] : [e.label]),
      ...(e.value === undefined || e.secure ? [] : [e.value]),
    ]),
  ];
  if (text.some((entry) => CONSENT_WORD.test(normaliseLabel(entry)))) return 'consent-wording';
  if (planTargets.some((target) => target.declared && targetOnScreen(screen, target.declared)))
    return 'plan-names-control';
  const reactOnly = screen.elements.filter((e) => e.ref.startsWith('react:'));
  if (
    (screen.semanticUnassociatedReact ?? 0) !== reactOnly.length ||
    !reactOnly.every((e) => behindPresentedModal(screen, e))
  )
    return 'react-control-in-front';
  const record = planTargets[0].pressRecord;
  if (record?.label === undefined || record.controls === undefined) return 'tap-record-unknown';
  if (declinesOptIn(record.label) || acceptForm(record.label)) return 'tap-was-answer';
  const identities = [controlIdentity(optIn.decline), controlIdentity(optIn.accept)];
  if (record.controls.some((identity) => identities.includes(identity)))
    return 'same-control-before-tap';
  return undefined;
}

export const completeCapture = (screen: Screen): boolean =>
  (screen.captureCoverage?.native ?? screen.coverage?.native) === 'complete' &&
  screen.coverage?.react === 'complete';

export interface PlannedSurface {
  container?: string;
}

function modalContainers(screen: Screen): Array<string | undefined> | undefined {
  const evidence = screen.reactHostEvidence;
  const typography = evidence?.typography;
  if (!evidence?.complete || !typography?.complete) return undefined;
  return typography.nodes.flatMap((node, index) => {
    if (!MODAL_HOST_TYPES.has(node.hostType ?? '')) return [];
    const host = evidence.hosts[index];
    const id = host?.testID || host?.nativeID;
    return [id ? JSON.stringify([node.hostType, id]) : undefined];
  });
}

export function plannedSurface(after: Screen, before?: Screen): PlannedSurface {
  if (
    !before ||
    before.front !== 'app' ||
    after.front !== 'app' ||
    !completeCapture(before) ||
    !completeCapture(after)
  )
    return {};
  const containers = modalContainers(after);
  const previous = modalContainers(before);
  if (previous && containers?.length === 1 && containers[0] && !previous.includes(containers[0]))
    return { container: containers[0] };
  return {};
}

export function protectionLapses(passed: Screen): boolean {
  return (
    passed.front === 'app' &&
    completeCapture(passed) &&
    optInShape(passed) === undefined &&
    !passed.elements.some(
      (e) =>
        !e.offscreen &&
        !e.semantic?.nativePresence?.structural &&
        e.label !== undefined &&
        DECLINE_LABELS.has(e.label) &&
        (e.semantic?.press === 'supported' ||
          e.semantic?.press === 'unknown' ||
          ['button', 'link', 'cell', 'switch'].includes(e.kind)),
    )
  );
}

const DECLINE_WORDS: ReadonlySet<string> = new Set([...DECLINE_LABELS].map(normaliseLabel));

// The planned press's tapped label, read from its dispatch capture, is a decline label.
export function isDeclinePress(record: PressRecord | undefined): boolean {
  return record?.label !== undefined && DECLINE_WORDS.has(record.label);
}

// A planned press on a decline control closes what it was pressed on rather than opening a
// screen. When its own read-back already satisfies the lapse rule and no longer shows the tapped
// label anywhere, the press arms no protection.
export function declinePressClosed(record: PressRecord | undefined, readback: Screen): boolean {
  return (
    isDeclinePress(record) &&
    protectionLapses(readback) &&
    // The tapped control is gone in any spelling, offscreen and static text included.
    !readback.elements.some(
      (e) => e.label !== undefined && normaliseLabel(e.label) === record!.label,
    )
  );
}

export function surfaceGone(screen: Screen, surface: PlannedSurface): boolean {
  if (screen.front !== 'app' || !completeCapture(screen) || !surface.container) return false;
  const containers = modalContainers(screen);
  return containers !== undefined && !containers.includes(surface.container);
}

function hasPlannedReactAncestor(
  screen: Screen,
  element: Element,
  targets: readonly RecoveryTarget[],
): boolean {
  const evidence = screen.reactHostEvidence;
  const typography = evidence?.typography;
  if (!evidence?.complete || !typography) return false;
  // The native nodes of one host's own instance, so a repeated test ID does not lend one
  // container's text to another. Undefined where the instances cannot be told apart.
  const instanceOf = (host: number, sharing: Element[]): Element[] | undefined => {
    const associated = sharing.filter((e) => associatedHostOf(e) === host);
    if (associated.length) return associated;
    const id = evidence.hosts[host].testID;
    const twins = typography.nodes.filter((_, i) => evidence.hosts[i]?.testID === id);
    // A presented sheet offsets its native frames, so an ID nothing repeats needs no frame.
    if (twins.length === 1 && sharing.length === 1) return sharing;
    const rect = typography.nodes[host].rect;
    // Android frames are pixels against a calibrated origin, which this does not derive.
    if (screen.pointScale !== undefined || !rect) return undefined;
    const unmoved = { scale: 1, x: 0, y: 0, tolerance: 0 };
    if (twins.filter((twin) => sameFrame(twin.rect, rect, unmoved)).length !== 1) return undefined;
    const framed = sharing.filter((e) => {
      const window = windowOf(e);
      const origin = window && elementFrame(window);
      return !!origin && sameFrame(rect, elementFrame(e), { ...unmoved, x: origin.x, y: origin.y });
    });
    return framed.length === 1 ? framed : undefined;
  };
  const underPlanned = (index: number): boolean => {
    for (const parent of hostPath(typography, index)?.slice(1) ?? []) {
      const id = evidence.hosts[parent]?.testID;
      if (id) {
        const sharing = screen.elements.filter((e) => e.testID === id);
        // Where instances cannot be told apart, a control with its own test ID stays protected.
        const own = instanceOf(parent, sharing) ?? (element.testID ? sharing : []);
        if (
          targets.some(
            (target) =>
              matchesTarget({ testID: id }, target) || own.some((e) => matchesTarget(e, target)),
          )
        )
          return true;
      }
      const type = typography.nodes[parent].hostType;
      // A modal is a separate surface; its React parents do not own the controls inside it.
      if (MODAL_HOST_TYPES.has(type ?? '')) break;
    }
    return false;
  };
  if (element.testID)
    return evidence.hosts.some(
      (host, index) => host.testID === element.testID && underPlanned(index),
    );
  // Without a test ID the control joins no host, and the iOS tree can list a containing view beside
  // it rather than above it, so only its frame and label tie it to React.
  const host = labelledFrameHostOf(element);
  return host !== undefined && underPlanned(host);
}

function matchesTarget(
  element: Pick<Element, 'testID' | 'label' | 'semantic'>,
  target: Target,
): boolean {
  return (
    target.quoted !== undefined &&
    ((target.exact !== 'text' && element.testID === target.quoted) ||
      (target.exact !== 'id' &&
        !element.semantic?.nativePresence?.structural &&
        element.label === target.quoted))
  );
}

export function loginWall(screen: Screen, marker: LoginMarker): boolean {
  return screen.elements.some(
    (e) =>
      !e.offscreen &&
      ((marker.id !== undefined && e.testID === marker.id) ||
        (marker.text !== undefined && e.label === marker.text)),
  );
}
