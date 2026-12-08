import type { Step, Target } from './plan.js';
import { semanticDisabled, type Element, type Kind, type Screen } from './screen.js';
import { ObservedPrivacy, MASK } from './privacy.js';
import { scrollUntilBand, type HiddenInputGap } from './resolve.js';
import { FIXED_CONTROL_WORDS } from './recover.js';
import { isRecord } from './questions.js';
import { named } from './identity.js';
import { hiddenFromAccessibility } from './hidden-text.js';

export const MISS_REASONS = [
  'absent',
  'only-in-aggregated-label',
  'not-scrollable',
  'present-but-unavailable',
  'evidence-incomplete',
] as const;
export const MISS_MATCHES = ['exact', 'inside-label', 'near'] as const;
export const MISS_CANDIDATES = 20;
export const MISS_TEXT = 256;
const SCAN_LIMIT = 2000;
const MATCH_TEXT = 4096;

export interface TargetMissDiagnostic {
  kind: 'target-miss';
  line: number;
  reason: (typeof MISS_REASONS)[number];
  truncated: boolean;
  labelsWithheld?: true;
  candidates: Array<{
    identifier?: string;
    label?: string;
    match: (typeof MISS_MATCHES)[number];
    aggregated: boolean;
  }>;
}

const words = (text: string): string[] =>
  text
    .normalize('NFC')
    .toLocaleLowerCase('en-US')
    .match(/[\p{L}\p{N}]+/gu) ?? [];

export function placeholderPairingGap(
  target: Target,
  screen: Screen,
  kind: Step['kind'],
): 'unknown' | 'incomplete' | undefined {
  const observed = [screen.captureCoverage?.react, screen.coverage?.react];
  const coverage = observed.includes('incomplete')
    ? 'incomplete'
    : observed.includes('unknown') || observed.every((side) => side === undefined)
      ? 'unknown'
      : 'complete';
  if (
    kind !== 'fill' ||
    target.quoted === undefined ||
    target.exact === 'id' ||
    coverage === 'complete' ||
    screen.elements.some((element) => names(target, element, kind))
  )
    return;
  const unnamed = screen.elements.filter(
    (element) =>
      element.kind === 'input' &&
      !element.ref.startsWith('react:') &&
      !element.offscreen &&
      element.visibilityEvidence !== 'unresolved' &&
      !element.testID &&
      !element.label &&
      element.value === undefined &&
      !element.placeholder,
  );
  return unnamed.length === 1 ? coverage : undefined;
}

export function targetMissDiagnostic(
  target: Target,
  screen: Screen,
  line: number,
  scrolling: boolean,
  privacy: ObservedPrivacy,
  kind: Step['kind'],
  includeMaskNotice = false,
): TargetMissDiagnostic {
  const query = target.quoted ?? target.phrase;
  const wantedWords = new Set(words(query.slice(0, MATCH_TEXT)));
  const candidates: TargetMissDiagnostic['candidates'] = [];
  let exact = false;
  let inside = false;
  let unresolved = false;
  let scanIncomplete = screen.elements.length > SCAN_LIMIT || query.length > MATCH_TEXT;
  let truncated = scanIncomplete;
  const withheld = privacy.textWithheld(screen) !== undefined;
  const maskNotice = includeMaskNotice && withheld;
  const display = (text: string) =>
    privacy
      .redact(text)
      .slice(0, MISS_TEXT)
      .replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
  for (const element of screen.elements.slice(0, SCAN_LIMIT)) {
    if (element.offscreen && element.visibilityEvidence !== 'unresolved') continue;
    const label = element.label ?? '';
    const identifier = element.testID ?? '';
    if (label.length > MATCH_TEXT || identifier.length > MATCH_TEXT) {
      scanIncomplete = true;
      truncated = true;
    }
    const parts = target.exact === 'id' ? [] : words(label.slice(0, MATCH_TEXT));
    const contained =
      target.exact !== 'id' &&
      query.length > 0 &&
      query.length <= MATCH_TEXT &&
      label.length > query.length &&
      label.slice(0, MATCH_TEXT).includes(query);
    const direct = names(target, element, kind);
    if (element.visibilityEvidence === 'unresolved') {
      unresolved ||= direct || contained;
      continue;
    }
    exact ||= direct;
    inside ||= contained;
    const near = [
      ...parts,
      ...(target.exact === 'text' ? [] : words(identifier.slice(0, MATCH_TEXT))),
    ].some((word) => wantedWords.has(word));
    if (!direct && !contained && !near) continue;
    if (candidates.length >= MISS_CANDIDATES) {
      truncated = true;
      continue;
    }
    candidates.push({
      ...(identifier ? { identifier: maskNotice ? MASK : display(identifier) } : {}),
      ...(label ? { label: withheld ? MASK : shown(privacy.redactElementLabel(element)) } : {}),
      match: direct ? 'exact' : contained ? 'inside-label' : 'near',
      aggregated:
        target.exact !== 'id' &&
        (contained || element.semantic?.nativePresence?.labelSource === 'descendant'),
    });
  }
  const incomplete =
    (screen.captureCoverage?.native ?? screen.coverage?.native) !== 'complete' ||
    scanIncomplete ||
    unresolved ||
    placeholderPairingGap(target, screen, kind) !== undefined;
  return {
    kind: 'target-miss',
    line,
    truncated,
    ...(maskNotice ? { labelsWithheld: true as const } : {}),
    candidates,
    reason:
      target.quoted === undefined
        ? 'evidence-incomplete'
        : exact
          ? 'present-but-unavailable'
          : incomplete
            ? 'evidence-incomplete'
            : inside
              ? 'only-in-aggregated-label'
              : scrolling && !scrollUntilBand(target, screen)
                ? 'not-scrollable'
                : 'absent',
  };
}

// Two independent facts about a masked input on the shown observation; null means the source did not establish it.
export interface MaskedInputState {
  empty: boolean | null;
  hasError: boolean | null;
}

// The last observed screen's controls for a failed step's receipt: roles, states and protected names only.
export interface ScreenNow {
  ageMs: number;
  afterDispatch: boolean;
  front: Screen['front'];
  coverage: 'complete' | 'incomplete';
  controls: Array<{
    role: Kind;
    id?: string;
    label?: string;
    primary?: true;
    enabled: boolean;
    hittable: boolean;
    offscreen: boolean;
    maskedInputState?: MaskedInputState;
  }>;
  counts: { controls: number; enabled: number; hidden: number };
}

// No qualified source reports either fact yet, so every masked native input carries two unknowns.
const UNKNOWN_MASKED_INPUT: Readonly<MaskedInputState> = Object.freeze({
  empty: null,
  hasError: null,
});

const maskedNativeInput = (element: Element): boolean =>
  element.secure &&
  !element.ref.startsWith('react:') &&
  (element.semantic?.nativePresence?.kind ?? element.kind) === 'input';

const CONTROL_KINDS: ReadonlySet<Kind> = new Set(['button', 'input', 'switch', 'link', 'cell']);

const shown = (text: string): string =>
  text.slice(0, MISS_TEXT).replace(/[\uD800-\uDFFF]/gu, '\uFFFD');

const names = (target: Target, element: Element, kind: Step['kind']): boolean =>
  target.quoted !== undefined && named(element, target.quoted, kind, target.exact);

// Under withheld text only QaReN's own control words leave, and never from a possible input or private value.
const fixedWord = (element: Element, privacy: ObservedPrivacy): string =>
  element.label !== undefined &&
  FIXED_CONTROL_WORDS.has(element.label) &&
  privacy.redactElementLabel(element) === element.label
    ? element.label
    : MASK;

export function screenNow(
  screen: Screen,
  target: Target,
  ageMs: number,
  afterDispatch: boolean,
  privacy: ObservedPrivacy,
  kind: Step['kind'],
  // A failed authored Wait after a secret Fill and a planned submit only.
  maskedInputs = false,
): ScreenNow {
  const withheld = privacy.textWithheld(screen) !== undefined;
  const all = screen.elements
    .slice(0, SCAN_LIMIT)
    .filter(
      (element) =>
        !element.ref.startsWith('react:') &&
        (CONTROL_KINDS.has(element.semantic?.nativePresence?.kind ?? element.kind) ||
          element.semantic?.press === 'supported' ||
          element.semantic?.fill === 'supported'),
    );
  const primary = all.find(
    (element) =>
      element.kind === 'button' &&
      !semanticDisabled(element) &&
      element.hittable &&
      !element.offscreen &&
      ['continue', 'next', 'done', 'submit', 'confirm', 'ok', 'save'].includes(
        (withheld ? MASK : privacy.redactElementLabel(element)).trim().toLowerCase(),
      ),
  );
  // Target matches lead; a primary beyond the cap takes the final slot.
  const ordered = [
    ...all.filter((e) => names(target, e, kind)),
    ...all.filter((e) => !names(target, e, kind) && !e.offscreen),
    ...all.filter((e) => !names(target, e, kind) && e.offscreen),
  ];
  const controls = ordered.slice(0, MISS_CANDIDATES);
  if (primary && !controls.includes(primary)) controls[controls.length - 1] = primary;
  return {
    ageMs: Math.max(0, Math.round(ageMs)),
    afterDispatch,
    front: screen.front,
    coverage:
      (screen.captureCoverage?.native ?? screen.coverage?.native) === 'complete'
        ? 'complete'
        : 'incomplete',
    controls: controls.map((element) => ({
      role: element.kind,
      ...(element === primary ? { primary: true as const } : {}),
      // An identifier holding any private value is masked whole.
      ...(element.testID
        ? {
            id:
              privacy.redactIdentifier(element.testID) === element.testID
                ? shown(element.testID)
                : MASK,
          }
        : {}),
      ...(element.label
        ? {
            label: withheld
              ? fixedWord(element, privacy)
              : shown(privacy.redactElementLabel(element)),
          }
        : {}),
      enabled: !semanticDisabled(element),
      hittable: element.hittable,
      offscreen: element.offscreen,
      ...(maskedInputs && maskedNativeInput(element)
        ? { maskedInputState: { ...UNKNOWN_MASKED_INPUT } }
        : {}),
    })),
    counts: {
      controls: all.length,
      enabled: all.filter((e) => !semanticDisabled(e)).length,
      hidden: all.filter((e) => e.offscreen).length,
    },
  };
}

// One deterministic plan edit per miss reason; it states observations and carries no app text.
export function missSuggestion(
  reason: TargetMissDiagnostic['reason'] | 'ambiguous',
  target: Target,
  screen: Screen,
  now: ScreenNow,
  line: number,
  kind: Step['kind'],
  // Hidden-text advice is iOS only; elsewhere today's advice stands.
  ios = false,
): string {
  const step = `line ${line}`;
  if (target.quoted === undefined)
    return `the target of ${step} is described rather than quoted; quote a label or testID listed in failure.screen`;
  switch (reason) {
    case 'ambiguous':
      return `the target of ${step} matched more than one control on the last observed screen; quote a testID only one control in failure.screen carries, or give the control a unique testID`;
    case 'present-but-unavailable': {
      const matches = screen.elements.filter((e) => !e.offscreen && names(target, e, kind));
      const state = !matches.length
        ? undefined
        : matches.every(semanticDisabled)
          ? 'disabled'
          : matches.every((e) => !e.hittable)
            ? 'not hittable'
            : kind === 'fill' && matches.every((e) => e.kind !== 'input')
              ? 'not a text field'
              : undefined;
      return state === 'disabled'
        ? `on the last observation the target of ${step} was on screen and disabled; consider adding, before ${step}, the step that enables it`
        : state === 'not hittable'
          ? `on the last observation the target of ${step} was on screen and not hittable; consider adding, before ${step}, the step that uncovers it, or check the screen's orientation and frame if it is a rotated modal`
          : state === 'not a text field'
            ? `on the last observation the target of ${step} was on screen but was not a text field; quote the testID of the text field itself, or move this testID onto the field in the app`
            : `on the last observation the target of ${step} was on screen but could not take this step; compare its role and state in failure.screen with the step`;
    }
    case 'absent': {
      // A text hidden on a screen behind this one names no button; the plain advice fits it better.
      const button =
        ios && (kind === 'press' || kind === 'wait')
          ? hiddenFromAccessibility(target, screen, 'exact')?.button
          : undefined;
      if (button)
        return button.labelled
          ? `the target of ${step} is text the app hides from accessibility inside a button with its own label; quote that button's label, or its testID if failure.screen lists one`
          : `the target of ${step} is text the app hides from accessibility; quote the testID of the button that holds it if failure.screen lists one, or give that button an accessibilityLabel in the app`;
      const enabled = now.controls.filter((c) => c.enabled && !c.offscreen).length;
      return `the target of ${step} was not on the last observed screen, which lists ${enabled} enabled controls in failure.screen; consider reading that screen in source and inserting the missing step before ${step}`;
    }
    case 'only-in-aggregated-label':
      return `the target of ${step} is only part of a larger label; quote the container's testID instead`;
    case 'not-scrollable':
      return `no scrollable area that could reveal the target of ${step} was observed; consider scrolling a named container or inserting the step that reveals the target`;
    case 'evidence-incomplete': {
      const gap = placeholderPairingGap(target, screen, kind);
      if (gap)
        return `placeholder pairing was unavailable because React coverage on this screen is ${gap}; target the field by test id`;
      return 'the last capture was incomplete; one re-run is reasonable, then report';
    }
  }
}

const HIDDEN_ADVICE_OPENING = 'Android reports the target of line ';

// What the hidden-in-place advice names: a block's starts on: line ('block-start'), the condition the read
// failure.screen shows lacks ('not-input' and the read's gaps), a saved presence-form line quoting a label rather
// than the stored testID ('stored-label'), a Wait not written in a presence form ('form'), or none the read shows
// ('unmet').
export type HiddenInPlaceNeed = HiddenInputGap | 'block-start' | 'stored-label' | 'form' | 'unmet';

const VISIBLE_PART =
  'wait for the testID of a visible part of the field, such as its wrapper or a digit box';

// The next step after a Wait's failure whose reported read (failure.screen's) shows the target hidden in place, in
// fixed, value-free words: never the id, a label or a count.
export function hiddenInPlaceSuggestion(need: HiddenInPlaceNeed, line: number): string {
  const input = `${HIDDEN_ADVICE_OPENING}${line} as an input that is not visible to the user (hidden in place)`;
  switch (need) {
    case 'block-start':
      return `${HIDDEN_ADVICE_OPENING}${line} as not visible to the user (hidden in place); a block's starts on: line counts only what the user can see. Use the testID of a visible control of that screen in starts on:, then re-record the block if it is saved.`;
    case 'not-input':
      return `${HIDDEN_ADVICE_OPENING}${line} as not visible to the user (hidden in place); a Wait counts a hidden element present only when it is a native text input. Wait for the testID of a visible control instead.`;
    case 'stored-label':
      return `${input}; this saved line quotes other text than the input's testID, and a Wait counts such an input present only when its line quotes that testID. Quote the field's testID itself in the saved plan line, then re-record the block, or wait for a visible control.`;
    case 'form':
      return `${input}; only a Wait written Wait for "<testID>", optionally followed by "to appear", or Wait until "<testID>" appears counts such an input present. If the plan needs only the input to be present, write line ${line} in one of those forms; otherwise ${VISIBLE_PART}.`;
    case 'disabled':
      return `${input}; on the read failure.screen shows it is disabled, and a Wait counts a hidden input present only while it is enabled. If an earlier step enables the field, put it before line ${line}; otherwise ${VISIBLE_PART}.`;
    case 'capture':
      return `${input}; the read failure.screen shows is not a complete capture with the app in front, and a Wait counts a hidden input present only on such a read. Close what is in front of the app before line ${line}, or ${VISIBLE_PART}.`;
    case 'covered':
      return `${input}; on the read failure.screen shows its centre does not pass the keyboard and overlay clearance check a visible testID passes. Dismiss the keyboard or bring the field clear before line ${line}, or ${VISIBLE_PART}.`;
    case 'viewport':
    case 'unmet':
      // Not a gap the read shows: only what this Wait did not establish, since some exclusions (such as an
      // ancestor outside the screen) leave every condition above apparently met.
      return `${input}; this Wait did not establish the input's presence during polling. Wait for the testID of a visible part of the field, such as its wrapper or a digit box.`;
  }
}

// Whether a failure's advice is that fixed hidden-in-place edit (carried through a nested login replay).
export function isHiddenInPlaceSuggestion(suggestion: string | undefined): boolean {
  return suggestion !== undefined && suggestion.startsWith(HIDDEN_ADVICE_OPENING);
}

// The first step after launch polled out its allowance; `quoted` is the plan's own literal, already redacted.
export function launchMissSuggestion(quoted: string, line: number, waitLine?: number): string {
  const insert = `insert Wait for "${quoted}" before line ${line}`;
  return waitLine === undefined
    ? `${insert}; the first screen had not rendered it yet`
    : `${insert}, or move line ${waitLine}'s wait to an element that renders with it`;
}

export function cleanTargetMiss(
  value: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (
    !Number.isSafeInteger(value.line) ||
    (value.line as number) <= 0 ||
    !MISS_REASONS.includes(value.reason as TargetMissDiagnostic['reason']) ||
    typeof value.truncated !== 'boolean' ||
    (value.labelsWithheld !== undefined && value.labelsWithheld !== true) ||
    !Array.isArray(value.candidates) ||
    value.candidates.length > MISS_CANDIDATES ||
    Object.keys(value).some(
      (key) =>
        !['kind', 'line', 'reason', 'truncated', 'candidates', 'labelsWithheld'].includes(key),
    )
  )
    return;
  for (const candidate of value.candidates) {
    if (
      !isRecord(candidate) ||
      typeof candidate.aggregated !== 'boolean' ||
      !MISS_MATCHES.includes(candidate.match as (typeof MISS_MATCHES)[number]) ||
      Object.keys(candidate).some(
        (key) => !['identifier', 'label', 'match', 'aggregated'].includes(key),
      )
    )
      return;
    for (const key of ['identifier', 'label']) {
      if (
        candidate[key] !== undefined &&
        (typeof candidate[key] !== 'string' ||
          (candidate[key] as string).length > MISS_TEXT ||
          (value.labelsWithheld === true && candidate[key] !== MASK))
      )
        return;
    }
  }
  return value;
}
