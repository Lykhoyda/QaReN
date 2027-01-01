import { foldCase } from './letter-case.js';
import type { Element, EvidenceStatus, Kind, NativeNode, Screen } from './screen.js';
import { redactApiKey } from '../util/redact.js';
import { ancestorsOf, elementFrame, hasPlainViewWords, testIDIsLabel } from './screen.js';
import {
  lineEdges,
  type ListedCause,
  listedSpans,
  type ListedSummary,
  ListedTexts,
  type ToastAnswer,
} from './listed-private.js';

export const WITHHOLD_CAUSES = [
  'runtime-input',
  'concealed-fill',
  'secure-field',
  'input-value',
  'generic-value',
  'code-row',
  'echo',
  'continued-private',
  // Not a privacy latch: the run's device gives no screenshots in this build.
  'physical-device',
  // Not a privacy latch either: the run's own setting withholds pictures of the app.
  'run-policy',
  // The run answers app requests from fixture files, whose content may be on any screen.
  'request-fixture',
  // A secure field held a value this run can neither read nor explain by what it typed there.
  'unread-secure',
  // Neither withholds a picture inside the run: a listed text was on screen, or a read that could have shown one failed.
  'listed-private',
  'listed-unread',
] as const;
export type WithholdCause = (typeof WITHHOLD_CAUSES)[number];
export type ScreenWithholdCause = Extract<
  WithholdCause,
  'continued-private' | 'run-policy' | 'request-fixture' | 'unread-secure'
>;
export const MEDIA_KINDS = [
  'input',
  'other',
  'text',
  'button',
  'cell',
  'image',
  'switch',
  'link',
] as const satisfies readonly Kind[];
export const MEDIA_SOURCES = [
  'typed',
  'observed',
  'concealed',
  'secret',
  'code',
  'input',
  'listed-text',
] as const satisfies readonly Provenance[];
export interface MediaLatch {
  reason: WithholdCause;
  kind?: Kind;
  source?: Provenance;
}

export const MASK = '•••';
export const SCREEN_TEXT_WITHHELD = '[screen text withheld: a secure field is on screen]';
export const INPUT_SCREEN_TEXT_WITHHELD =
  '[screen text withheld: the run holds secret runtime inputs]';
export const CONTINUED_SCREEN_TEXT_WITHHELD =
  '[screen text withheld: the check this run continues saw private text]';

export const POLICY_SCREEN_TEXT_WITHHELD =
  "[screen text withheld: this run does not keep text from the app's screen]";

export const FIXTURE_SCREEN_TEXT_WITHHELD = '[screen text withheld: request fixtures]';

export const UNREAD_SECURE_SCREEN_TEXT_WITHHELD =
  '[screen text withheld: a secure field held a value this run did not type]';

export const devErrorWithheld = (lines: number): string =>
  `A development error overlay was in front; ${lines} lines withheld.`;

export function concealsScreen(screen: Screen): boolean {
  return screen.elements.some((element) => element.secure);
}

interface InputPrivacy {
  values: string[];
  // The native node's own value, '' when it reported none. A secure field never shows its content here as text.
  nativeValue?: string;
  // The app's React tree holds this field's controlled value as empty.
  reactEmpty?: boolean;
  // The app's React tree proves the native label is this field's authored accessibilityLabel, not its text.
  reactOwnLabel?: boolean;
  nativeLabelMayBeValue: boolean;
  checkSubject: EvidenceStatus;
}

const inputPrivacy = new WeakMap<Element, InputPrivacy>();
interface PrivateSubject {
  names: string[];
  uncertain: boolean;
  unassociated: boolean;
}

const privateScreens = new WeakMap<
  Screen,
  {
    values: string[];
    secrets: string[];
    // Masked reads equal to their own field's placeholder and read as nothing else on this screen.
    fieldNames: string[];
    subjects: PrivateSubject[];
    sensitivePixels: boolean;
    cause?: MediaLatch;
  }
>();
const uncertainPrivateInputs = new WeakSet<Element>();
// Elements of a screen observed while the run withholds its screens: a diagnostic names their identifiers only masked.
const withheldIdentifiers = new WeakSet<Element>();

export function shownIdentifier(element: Element): string | undefined {
  return identifierBeside(element, element.testID);
}

// The testID of another view on an element's screen, which only React lists.
export function identifierBeside(element: Element, testID: string | undefined): string | undefined {
  return testID && withheldIdentifiers.has(element) ? MASK : testID;
}

export function capturePrivateScreen(
  screen: Screen,
  facts: {
    values: readonly string[];
    secure: boolean;
    testID?: string;
    elements: Element[];
    associationUnique: boolean;
    labelMayBeValue?: boolean;
  }[],
): void {
  const values = new Set<string>();
  const add = (value: string): void => {
    if (value) values.add(value);
    if (value.trim()) values.add(value.trim());
  };
  const secrets = new Set<string>();
  const reads = new Set<string>();
  const names = new Set<string>();
  // iOS reads an empty field's placeholder as its value or, for a secure field, its label, exactly as it reads typed
  // text equal to the placeholder. Only proof the field is empty makes such a read the placeholder: the field's own
  // React TextInput holding its controlled value as empty while its visible native input host, bound by the same unique
  // testID, holds no text, or a secure field's native value showing nothing or the placeholder. Any other native text,
  // such as the bullets a secure field shows for typed text, contradicts that proof. Such a read is masked like any read
  // but names the field rather than holding private text; without proof it stays private.
  const note = (value: string, fields: readonly Element[]): void => {
    add(value);
    const placeholder = fields.some((field) => {
      const shown = field.placeholder?.trim();
      const facts = inputPrivacy.get(field);
      const native = facts?.nativeValue?.trim();
      const nativeEmpty = native === undefined || native === '' || native === shown;
      const secureEmpty = field.secure && native !== undefined && nativeEmpty;
      return (
        !!shown &&
        shown === value.trim() &&
        nativeEmpty &&
        (facts?.reactEmpty === true || secureEmpty)
      );
    });
    const into = placeholder ? names : reads;
    if (value) into.add(value);
    if (value.trim()) into.add(value.trim());
  };
  // A secure field's label counts as a possible value: iOS reads an unlabelled one's placeholder there. Proof that the
  // label is the field's authored accessibilityLabel makes it the field's name, still masked like any read; a value
  // read equal to it elsewhere stays a read, since fieldNames drops any name also read.
  const noteLabel = (element: Element): void => {
    const label = element.label;
    if (!label) return;
    if (inputPrivacy.get(element)?.reactOwnLabel !== true) return note(label, [element]);
    add(label);
    names.add(label);
    if (label.trim()) names.add(label.trim());
  };
  const subjects: PrivateSubject[] = [];
  let unassociatedSecure = false;
  for (const fact of facts) {
    fact.values.forEach((value) => note(value, fact.elements));
    if (fact.secure) fact.values.filter(Boolean).forEach((value) => secrets.add(value));
    const uncertain =
      fact.secure || !fact.associationUnique || inputCheckSubject(fact.elements[0]) !== 'supported';
    subjects.push({
      names: [
        ...new Set(
          [fact.testID, ...fact.elements.flatMap((e) => [e.label, e.placeholder, e.testID])].filter(
            (name): name is string => !!name,
          ),
        ),
      ],
      uncertain,
      unassociated:
        fact.elements.length === 0 ||
        (!fact.associationUnique && !fact.elements.some((e) => e.label || e.placeholder)),
    });
    if (fact.secure) {
      for (const element of fact.elements) {
        for (const value of inputPrivacy.get(element)?.values ?? []) if (value) secrets.add(value);
        if (element.value) secrets.add(element.value);
        if (
          element.label &&
          ((fact.labelMayBeValue ?? fact.secure) || nativeLabelMayBeValue(element))
        )
          secrets.add(element.label);
      }
    }
    if (fact.secure && !fact.associationUnique) unassociatedSecure = true;
    for (const element of fact.elements) {
      if (uncertain) uncertainPrivateInputs.add(element);
      for (const value of inputPrivacy.get(element)?.values ?? []) note(value, [element]);
      if (element.value) note(element.value, [element]);
      if ((fact.labelMayBeValue ?? fact.secure) || nativeLabelMayBeValue(element))
        noteLabel(element);
    }
  }
  if (unassociatedSecure) {
    for (const element of screen.elements) {
      if (isPossibleInput(element) || element.kind === 'other' || element.value !== undefined) {
        uncertainPrivateInputs.add(element);
        for (const value of inputPrivacy.get(element)?.values ?? []) note(value, [element]);
        if (element.value) note(element.value, [element]);
        if (element.label) note(element.label, [element]);
      }
    }
  }
  const valued = new Set<Element>();
  for (const fact of facts)
    if (fact.values.some(Boolean)) for (const element of fact.elements) valued.add(element);
  const carriers = screen.elements.filter(
    (element) => inputValues({ ...screen, elements: [element] }).length > 0 || valued.has(element),
  );
  const sensitivePixels =
    values.size > 0 ||
    facts.some((fact) => fact.secure) ||
    inputValues(screen).length > 0 ||
    screen.elements.some((element) => element.secure);
  const secure =
    facts.some((fact) => fact.secure) || screen.elements.some((element) => element.secure);
  const input = carriers.some(
    (element) =>
      element.nativeKind === 'input' ||
      element.kind === 'input' ||
      element.semantic?.fill === 'supported',
  );
  const carrier = carriers[0];
  const cause: MediaLatch | undefined = !sensitivePixels
    ? undefined
    : secure
      ? { reason: 'secure-field' }
      : input
        ? { reason: 'input-value' }
        : { reason: 'generic-value', ...(carrier?.nativeKind ? { kind: carrier.nativeKind } : {}) };
  privateScreens.set(screen, {
    values: [...values],
    secrets: [...secrets],
    fieldNames: [...names].filter((name) => !reads.has(name)),
    subjects,
    sensitivePixels,
    cause,
  });
}

export function privateCheckSubjects(screen: Screen): readonly PrivateSubject[] {
  return privateScreens.get(screen)?.subjects ?? [];
}

export function mentionsPrivateValue(screen: Screen, text: string): boolean {
  return privateScreens.get(screen)?.values.some((value) => text.includes(value)) ?? false;
}

export function captureInputPrivacy(element: Element, data: InputPrivacy): void {
  inputPrivacy.set(element, data);
}

export function isPossibleInput(element: Element): boolean {
  return element.kind === 'input' || inputPrivacy.has(element);
}

export function inputCheckSubject(element: Element): EvidenceStatus {
  if (element.secure || uncertainPrivateInputs.has(element)) return 'unknown';
  return (
    inputPrivacy.get(element)?.checkSubject ??
    (element.kind === 'input' ? 'supported' : 'unsupported')
  );
}

export const PRIVATE_INPUT_CAUSES = [
  'secure-field',
  'unreadable-check-subject',
  'label-may-be-value',
] as const;
export type PrivateInputCause = (typeof PRIVATE_INPUT_CAUSES)[number];

export function privateInputCause(element: Element): PrivateInputCause | undefined {
  if (element.secure) return 'secure-field';
  if (inputCheckSubject(element) === 'unknown') return 'unreadable-check-subject';
  if (nativeLabelMayBeValue(element)) return 'label-may-be-value';
  return undefined;
}

export function isPrivateInput(element: Element): boolean {
  return privateInputCause(element) !== undefined;
}

export function nativeLabelMayBeValue(element: Element): boolean {
  return inputPrivacy.get(element)?.nativeLabelMayBeValue ?? false;
}

const BULLET = /[•●]/u;

// The bullets a secure field reads back when it holds text. iOS reports them as the value; Android reports the field's
// text, so its bullets, as the label. A placeholder made of bullets counts only without proof that the field is empty.
function secureBullets(element: Element): string | undefined {
  if (!element.secure) return undefined;
  const read = fieldTexts(element).find((text) => BULLET.test(text));
  return inputPrivacy.get(element)?.reactEmpty === true && read === element.placeholder?.trim()
    ? undefined
    : read;
}

const fieldTexts = (element: Element): string[] =>
  [
    inputPrivacy.get(element)?.nativeValue || element.value,
    nativeLabelMayBeValue(element) ? element.label : undefined,
  ].filter((text) => text !== undefined);

// Whether a reading is what a secure field shows for `value`, or with `partly` for the start of it. The native runners
// count a mask in graphemes or in UTF-16 units, and Android shows the last typed character for a moment.
function masks(reading: string, value: string, partly = false): boolean {
  const shown = reading.split('');
  return [
    value.split(''),
    [...new Intl.Segmenter().segment(value)].map((part) => part.segment),
  ].some(
    (typed) =>
      (partly ? shown.length < typed.length : shown.length === typed.length) &&
      shown.every((unit, index) => BULLET.test(unit) || unit === typed[index]),
  );
}

// One field this run typed into. Without a testID only a secure one is kept, and it is known by its place among the
// screen's inputs without one: two fields may share a label, and a filled Android field no longer shows its placeholder.
interface TypedField {
  ids: string[];
  place?: number;
  androidLabel?: string;
  label?: string;
  // None once the field no longer showed what was typed: it then explains nothing, but still counts as typed into.
  values: string[];
  // It has read back a whole typed value, so a shorter reading is no longer typing cut short.
  whole: boolean;
}

function explains(field: TypedField, reading: string): boolean {
  if (field.values.some((value) => masks(reading, value))) return (field.whole = true);
  return !field.whole && field.values.some((value) => masks(reading, value, true));
}

const authoredLabel = (element: Element | undefined): string | undefined => {
  const label = element?.label?.trim();
  return label && !BULLET.test(label) ? label : undefined;
};

const namesAnother = (field: TypedField, label: string | undefined): boolean =>
  !!label && !!field.label && label !== field.label;

// Android reports the accessibilityLabel of a field without a testID as its testID, also while the field is filled. So it
// tells a field from one with another label, but never from one that shares it.
const androidLabel = (element: Element | undefined): string | undefined =>
  element && testIDIsLabel(element) ? element.testID : undefined;

const ownTestID = (element: Element | undefined): string | undefined =>
  element && !testIDIsLabel(element) ? element.testID : undefined;

// Whether the input at the place of a typed field without a testID still holds what this run typed there. Once it was
// seen empty again, under another name or with any other text, the next bullets in it may be the app's.
function stillTyped(field: TypedField, element: Element | undefined): boolean {
  if (!element || androidLabel(element) !== field.androidLabel) return false;
  const shown =
    !element.secure &&
    fieldTexts(element).some((text) => field.values.some((value) => value.trim() === text.trim()));
  if (shown) return (field.whole = true);
  if (!element.secure || namesAnother(field, authoredLabel(element))) return false;
  const reading = secureBullets(element);
  return reading === undefined ? !field.whole : explains(field, reading);
}

// An input label equal to its own or a private value is that value, at any length.
function labelIsValue(element: Element, set: PrivateSet): boolean {
  if (nativeLabelMayBeValue(element)) return true;
  const own = (text: string | undefined) => text?.trim().normalize('NFC');
  const label = own(element.label);
  return (
    !!label &&
    isPossibleInput(element) &&
    [
      element.value,
      ...set.values.flatMap((value) => (value.provenance === 'listed-text' ? [] : [value.text])),
    ].some((value) => own(value) === label)
  );
}

export function inputValues(screen: Screen, evidenceOnly = false): string[] {
  return [
    ...new Set([
      ...(privateScreens.get(screen)?.values ?? []),
      ...screen.elements.flatMap((e) => {
        if (!isPossibleInput(e)) return [];
        const data = inputPrivacy.get(e);
        return [
          ...(!evidenceOnly || e.secure
            ? [...(data?.values ?? []).filter(Boolean), ...(e.value ? [e.value] : [])]
            : []),
          ...(data?.nativeLabelMayBeValue && e.label ? [e.label] : []),
        ];
      }),
    ]),
  ];
}

export function redactEvidence(
  screen: Screen,
  text: string,
  typed: readonly string[] = [],
): string {
  const privacy = new ObservedPrivacy(typed);
  privacy.observe(screen);
  return privacy.redact(text);
}

// 'listed-text': a text the project names as private; it masks by its own matching rule, in any letter case.
export type Provenance =
  | 'typed'
  | 'observed'
  | 'concealed'
  | 'secret'
  | 'code'
  | 'input'
  | 'listed-text';

export interface PrivateValue {
  text: string;
  provenance: Provenance;
}

export interface PrivateSet {
  values: readonly PrivateValue[];
  fragments?: readonly string[];
  // matchPrivate adds the place of each line end that a mask covers.
  ends?: Set<number>;
  // Words of a sentence QaReN itself wrote. Set only for that sentence, never for app or runner text.
  ownWords?: readonly string[];
}

// 'readable' decides whether a text on screen may be read from its pixels; it prints nothing.
export type Policy = 'model' | 'durable' | 'identifier' | 'persisted' | 'readable';
type Output = 'durable' | 'readable';

const WORD = '\\p{L}\\p{M}\\p{N}_';
export const SHORT = 3;
const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const chars = (text: string): number => [...text].length;
const lineEnds = (text: string): number[] => [...text.matchAll(/[\n\r]/g)].map((at) => at.index);
const linesOf = (text: string): string[] => text.split(/(?<=[\n\r])/);
const whole = (pattern: string): string => `(?<![${WORD}])${pattern}(?![${WORD}])`;

const TOKEN_NAME = 'QAREN_VALUE';
// The receipt, the pull request comment and the draw proof read these codes back from masked text, so a
// value that only shares letters with one must not hide it. A value that contains the whole code does: an app
// that shows the code then shows a part of that value. A closed list: a code-shaped pattern would also let an
// app's own ANNA_SCHMIDT through.
const READ_BACK_CODES = [
  'ANDROID_APP_NOT_READY',
  'ANDROID_DEVICE_LOW_MEMORY',
  'ANDROID_WALK_NOT_RESPONDING_IN_FRONT',
  'APP_LAUNCH_FAILED',
  'CHECK_UNSURE',
  'DRAW_AREA_TOO_SMALL',
  'DRAW_NOT_PROVEN',
  'DRAW_NOT_REGISTERED',
  'DRAW_PROOF_UNAVAILABLE',
  'DRAW_SURFACE_CHANGED',
  'FIELD_ABSENT',
  'FIELD_PRESENCE_UNSURE',
  'RN_ANDROID_RUNNER_DOWN',
  'RN_FAST_RUNNER_DOWN',
  'RN_FAST_RUNNER_START_TIMEOUT',
  'RUNNER_COMMANDS_STALE',
  'TARGET_AMBIGUOUS',
  'TARGET_NOT_FOUND',
  'TEXT_CUT',
  'UNEXPECTED_ERROR',
  'UNVERIFIED_DRAW',
  'UNVERIFIED_FILL',
  'UNVERIFIED_PRESS',
] as const;
const ownWordsPattern = (more: readonly string[] = []): RegExp =>
  new RegExp(
    whole(`(?:${TOKEN_NAME}(?:_+\\d+)?|${[...READ_BACK_CODES, ...more].join('|')})`),
    'gu',
  );
const OWN_WORDS = ownWordsPattern();

function forms(value: string): string[] {
  return [
    ...new Set(
      [value, value.trim()].flatMap((form) => [form, form.normalize('NFC'), form.normalize('NFD')]),
    ),
  ].filter(Boolean);
}

// Apps show a declared e-mail in parts or encoded, so each derived form is masked with it.
export function emailForms(value: string): string[] {
  const email = /^([^@\s]+)@([^@\s]+\.[^@\s]+)$/u.exec(value.trim());
  if (!email) return [];
  const [whole, local, domain] = email;
  return [
    ...new Set([
      encodeURIComponent(whole),
      ...['&#64;', '&#x40;', '&commat;'].map((at) => whole.replace('@', at)),
      local,
      encodeURIComponent(local),
      local.split('+')[0],
      domain,
    ]),
  ].filter((form) => chars(form) >= SHORT && form !== whole);
}

const DIGIT_GAP = '[\\s\\p{White_Space}\\p{P}\\p{S}]';
function digitForm(value: string): string | undefined {
  const digits = value.trim().replace(new RegExp(DIGIT_GAP, 'gu'), '');
  if (!/^\d{3,}$/.test(digits)) return undefined;
  return [...digits].join(`${DIGIT_GAP}*`);
}

export function matchPrivate(
  text: string,
  set: PrivateSet,
  policy: Policy,
  token?: (value: string) => string | undefined,
): { text: string; hit: boolean } {
  const rules = set.values
    .flatMap((value) => {
      if (value.provenance === 'listed-text') return [];
      const length = chars(value.text.trim());
      if (
        length < SHORT &&
        value.provenance !== 'secret' &&
        value.provenance !== 'code' &&
        value.provenance !== 'input'
      )
        return [];
      const candidates = forms(value.text).flatMap((form) =>
        value.provenance === 'input'
          ? [
              form,
              JSON.stringify(form).slice(1, -1),
              // Persisted decisions match the value itself, without its derived forms.
              ...(policy === 'persisted' ? [] : emailForms(form)),
            ]
          : [form],
      );
      const anyCase = value.provenance === 'input' && policy !== 'persisted';
      const patterns = [...new Set(candidates)].map((form) => ({
        pattern:
          value.provenance === 'code' || (value.provenance === 'secret' && length === 1)
            ? whole(escape(form))
            : anyCase
              ? escape(foldCase(form).text)
              : escape(form),
        length: form.length,
        anyCase,
      }));
      const digits = digitForm(value.text);
      if (digits) patterns.push({ pattern: digits, length: digits.length, anyCase: false });
      return patterns.map((pattern) => ({
        ...pattern,
        value: value.text,
        input: value.provenance === 'input',
      }));
    })
    .sort((a, b) => b.length - a.length);
  // Saved data and the choice to read a text's pixels compare parts as typed; output hides them in any letter case.
  const partsAnyCase = policy !== 'persisted' && policy !== 'readable';
  const fragments = (set.fragments ?? [])
    .flatMap(forms)
    .map((part) => (partsAnyCase ? foldCase(part).text : part));
  const listed = listedSpans(
    text,
    set.values.flatMap((value) => (value.provenance === 'listed-text' ? [value.text] : [])),
  );
  if (!rules.length && !fragments.length && !listed.length) return { text, hit: false };
  const ownWords = set.ownWords ? ownWordsPattern(set.ownWords) : OWN_WORDS;
  const sharesPart = (word: string): boolean => {
    const shown = partsAnyCase
      ? foldCase(
          word.replace(ownWords, (own) =>
            fragments.some((value) => value.includes(foldCase(own).text)) ? own : '\0',
          ),
        ).text
      : word;
    return fragments.some((value) => {
      const digits = value.replace(new RegExp(DIGIT_GAP, 'gu'), '');
      if (/^\d+$/u.test(value) || /^\d{3,}$/u.test(digits))
        return (word.match(/\d+/gu) ?? []).some((candidate) => digits.includes(candidate));
      const letters = [...value];
      return letters.some(
        (_, index) =>
          index + SHORT <= letters.length &&
          shown.includes(letters.slice(index, index + SHORT).join('')),
      );
    });
  };
  const folded = foldCase(rules.some((rule) => rule.anyCase) ? text : '');
  const matches = rules
    .flatMap((rule) =>
      [...(rule.anyCase ? folded.text : text).matchAll(new RegExp(rule.pattern, 'gu'))].map(
        (match) => {
          const start = rule.anyCase ? folded.starts[match.index] : match.index;
          const end = rule.anyCase
            ? folded.ends[match.index + match[0].length - 1]
            : match.index + match[0].length;
          return { start, end, rule, exact: forms(rule.value).includes(text.slice(start, end)) };
        },
      ),
    )
    .map((match) => ({ ...match, listed: false }));
  type Match = (typeof matches)[number];
  const inOrder = (a: Match, b: Match): number =>
    a.start - b.start ||
    b.end - a.end ||
    Number(b.exact) - Number(a.exact) ||
    b.rule.length - a.rule.length;
  matches.sort(inOrder);
  // The words that hold a part of a typed value are found before a listed text is masked: its mask would cut such a
  // word, and the rest of it can be too short to be known as a part.
  const words: Match[] = [];
  let from = 0;
  for (const { start, end } of [...matches, { start: text.length, end: text.length }]) {
    if (start < from) continue;
    for (const word of fragments.length ? text.slice(from, start).matchAll(/\S+/gu) : [])
      if (sharesPart(word[0]))
        words.push({
          start: from + word.index,
          end: from + word.index + word[0].length,
          rule: { pattern: '', length: 0, anyCase: partsAnyCase, value: '', input: true },
          exact: false,
          listed: false,
        });
    from = end;
  }
  const hidden = [
    ...matches,
    ...words,
    ...listed.map(({ start, end, value }) => ({
      start,
      end,
      rule: { pattern: value, length: value.length, anyCase: true, value, input: false },
      exact: false,
      listed: true,
    })),
  ].sort(inOrder);
  // Private texts that overlap leave no part of any of them readable once one of them is listed.
  const stretches: { end: number; listed: boolean }[] = [];
  for (const match of hidden) {
    const last = stretches.at(-1);
    stretches.push(
      last && match.start < last.end
        ? Object.assign(last, {
            end: Math.max(last.end, match.end),
            listed: last.listed || match.listed,
          })
        : { end: match.end, listed: match.listed },
    );
  }
  let projected = '';
  let offset = 0;
  for (const [index, { start, end, rule, exact }] of hidden.entries()) {
    if (start < offset) continue;
    const upTo = stretches[index].listed ? stretches[index].end : end;
    // A token stands for one value, so a mask that covers more than that value carries none.
    const named = policy === 'model' && (!rule.input || exact) && upTo === end;
    projected += text.slice(offset, start) + ((named ? token?.(rule.value) : undefined) ?? MASK);
    offset = upTo;
    for (const at of lineEnds(text.slice(start, upTo))) set.ends?.add(start + at);
  }
  return { text: projected + text.slice(offset), hit: hidden.length > 0 };
}

export function planLineBody(text: string): string {
  return text.replace(/^\s*\d+[.)]\s+/, '');
}

export function projectPlanLine(
  text: string,
  set: PrivateSet,
  policy: Policy = 'durable',
  token?: (value: string) => string | undefined,
): { text: string; hit: boolean } {
  const content = planLineBody(text);
  const prefix = text.slice(0, text.length - content.length);
  const projected = matchPrivate(content, set, policy, token);
  let hit = projected.hit;
  const body = projected.text.replace(
    /"([^"\n]*)"|“([^”\n]*)”/g,
    (quoted, straight: string | undefined, curly: string | undefined) => {
      const value = straight ?? curly;
      const entry = set.values.find(
        (entry) =>
          entry.provenance === 'typed' &&
          chars(entry.text.trim()) < SHORT &&
          forms(entry.text).includes(value!),
      );
      if (!entry) return quoted;
      hit = true;
      const replacement = policy === 'model' ? (token?.(entry.text) ?? MASK) : MASK;
      return quoted[0] + replacement + quoted[quoted.length - 1];
    },
  );
  return { text: prefix + body, hit };
}

const subsequence = (needle: string, haystack: string): boolean => {
  let at = 0;
  for (const char of haystack) if (char === [...needle][at]) at += 1;
  return at === [...needle].length;
};

type Frame = NonNullable<ReturnType<typeof elementFrame>>;
const boxText = (element: Element) => element.label || element.value || '';

function boxRows(boxes: Element[], frameOf: (element: Element) => Frame, gap: number): Element[][] {
  const bands: Element[][] = [];
  for (const element of [...boxes].sort((a, b) => frameOf(a).y - frameOf(b).y)) {
    const frame = frameOf(element);
    const band = bands.find((row) => {
      const first = frameOf(row[0]);
      return Math.abs(frame.y + frame.height / 2 - first.y - first.height / 2) <= 4;
    });
    if (band) band.push(element);
    else bands.push([element]);
  }
  return bands.flatMap((band) => {
    band.sort((a, b) => frameOf(a).x - frameOf(b).x);
    const widths = band.map((element) => frameOf(element).width).sort((a, b) => a - b);
    const middle = Math.floor(widths.length / 2);
    const median = widths.length % 2 ? widths[middle] : (widths[middle - 1] + widths[middle]) / 2;
    const rows: Element[][] = [[]];
    for (const element of band) {
      const row = rows[rows.length - 1];
      const previous = row[row.length - 1];
      const frame = frameOf(element);
      const before = previous && frameOf(previous);
      if (before && (frame.x <= before.x || frame.x - before.x - before.width > gap * median))
        rows.push([element]);
      else row.push(element);
    }
    return rows;
  });
}

// Text boxes by their own frames, plus cells measured by their container; a cell row spelling part of a filled value also counts.
export function codeBoxRows(screen: Screen, filled: readonly string[] = []): Element[][] {
  const visible = (element: Element) =>
    !element.offscreen && (elementFrame(element)?.width ?? 0) > 0;
  const texts = screen.elements.filter(
    (element) => visible(element) && element.kind === 'text' && chars(boxText(element)) <= 1,
  );
  const textBoxes = texts.filter(
    (element) =>
      !ancestorsOf(element).some(
        (ancestor) => texts.includes(ancestor) && boxText(ancestor) === boxText(element),
      ),
  );
  const textRow = (row: Element[]) =>
    row.length >= 3 && row.some((element) => chars(boxText(element)) === 1);
  const own = boxRows(textBoxes, (element) => elementFrame(element)!, 1.5).filter(textRow);
  const labelled = screen.elements.filter(
    (element) =>
      visible(element) &&
      element.kind !== 'text' &&
      element.kind !== 'input' &&
      !element.secure &&
      !element.ref.startsWith('react:') &&
      chars(element.label ?? '') === 1 &&
      !textBoxes.some(
        (inner) => ancestorsOf(inner).includes(element) && boxText(inner) === boxText(element),
      ),
  );
  const occupied = [...textBoxes, ...labelled];
  const cellParents = new Set(
    occupied.flatMap((element) =>
      [element, ...ancestorsOf(element)].flatMap((cell) => ancestorsOf(cell).slice(0, 1)),
    ),
  );
  const emptyCells = screen.elements.filter(
    (element) =>
      visible(element) &&
      (element.kind === 'other' || element.kind === 'button') &&
      !element.secure &&
      !element.ref.startsWith('react:') &&
      !boxText(element) &&
      cellParents.has(ancestorsOf(element)[0]) &&
      !occupied.some((box) => ancestorsOf(box).includes(element)),
  );
  const boxes = [...occupied, ...emptyCells];
  // A glyph-width Text inside a code cell is measured by its cell: the outermost framed ancestor holding no other box.
  const cellFrames = (boxes: Element[]) =>
    new Map(
      boxes.map((element) => {
        const frame = elementFrame(element)!;
        const ancestors = ancestorsOf(element);
        const shared = ancestors.findIndex((ancestor) =>
          boxes.some((other) => other !== element && ancestorsOf(other).includes(ancestor)),
        );
        const cell = ancestors
          .slice(0, shared < 0 ? ancestors.length : shared)
          .filter((ancestor) => elementFrame(ancestor) !== undefined)
          .at(-1);
        const outer = cell && elementFrame(cell)!;
        const contains =
          outer &&
          outer.width > 0 &&
          outer.x <= frame.x &&
          outer.y <= frame.y &&
          outer.x + outer.width >= frame.x + frame.width &&
          outer.y + outer.height >= frame.y + frame.height;
        return [element, contains ? outer : frame];
      }),
    );
  // Evenly spread cells (space-between on a wide phone) can sit up to two cell widths apart.
  const originalCells = cellFrames(occupied);
  const original = boxRows(occupied, (element) => originalCells.get(element)!, 2).filter((row) => {
    if (row.every((element) => element.kind === 'text')) return textRow(row);
    const spelled = row.map(boxText).join('');
    return (
      chars(spelled) >= 2 && filled.some((value) => subsequence(spelled, value.replace(/\s/gu, '')))
    );
  });
  const cells = cellFrames(boxes);
  const spread = boxRows(boxes, (element) => cells.get(element)!, 2).filter((row) => {
    const spelled = row.map(boxText).join('');
    return (
      row.length >= 2 &&
      chars(spelled) >= 1 &&
      filled.some((value) => subsequence(spelled, value.replace(/\s/gu, '')))
    );
  });
  const partialCovered = new Set(spread.flat());
  const rows = [
    ...spread,
    ...original.filter((row) => !row.every((element) => partialCovered.has(element))),
  ];
  const covered = new Set(rows.flat());
  return [...rows, ...own.filter((row) => !row.every((element) => covered.has(element)))];
}

// A one-character link can be a digit of a code, and Android does not say which views beside it belong to that code. So
// after a Fill a screen with such a link shows none of its one-character words, wherever they stand.
function wordsBesideShortLink(screen: Screen, filled: readonly string[]): Element[] {
  const words = screen.elements.filter((element) => {
    const text = boxText(element);
    if (element.offscreen || !elementFrame(element)?.width || chars(text) !== 1) return false;
    if (element.kind === 'text' || hasPlainViewWords(element)) return true;
    return element.kind !== 'input' && filled.some((value) => value.includes(text));
  });
  return words.some(hasPlainViewWords) ? words : [];
}

const NATIVE_TYPES = new Set([
  'Application',
  'Window',
  'Other',
  'Group',
  'StaticText',
  'Button',
  'Link',
  'Image',
  'Icon',
  'Cell',
  'Table',
  'CollectionView',
  'ScrollView',
  'TextField',
  'SecureTextField',
  'SearchField',
  'TextView',
  'Switch',
  'Toggle',
  'Slider',
  'Stepper',
  'Picker',
  'PickerWheel',
  'DatePicker',
  'SegmentedControl',
  'PageIndicator',
  'ProgressIndicator',
  'ActivityIndicator',
  'NavigationBar',
  'TabBar',
  'Toolbar',
  'Keyboard',
  'Key',
  'WebView',
  'Map',
  'Alert',
  'Sheet',
]);
export const SYSTEM_SCROLL_BAR_LABEL =
  /^(vertical|horizontal)\s+scroll\s+bar(?:,?\s*\d+\s+pages?)?$/i;
const BARE_PERCENT = /^\d{1,3}%$/;
// iOS may add one decimal digit and a (narrow) no-break space before %.
export const SCROLL_BAR_PERCENT = /^\d{1,3}(?:[.,]\d)?\s?%$/;
// The sink adds the 12-byte `qaren-core: ` prefix and a newline, keeping each line within 512 bytes.
const SENSITIVE_PIXELS_LIMIT = 499;
const SHAPE_LIMIT = 4;

const shapeType = (type: string | undefined): string =>
  type !== undefined && (NATIVE_TYPES.has(type) || /^Element\(\d{1,3}\)$/.test(type))
    ? type
    : 'unlisted';

function labelClass(label: string | undefined): string {
  const text = label?.trim();
  if (!text) return 'none';
  if (SYSTEM_SCROLL_BAR_LABEL.test(text)) return 'sb-exact';
  return /scroll\s*bar/i.test(text) ? 'sb-loose' : 'other';
}

function valueClass(value: string | undefined): string {
  if (value === undefined) return 'none';
  if (BARE_PERCENT.test(value)) return 'pct';
  if (/^\d{1,3}(?:[.,]\d+)?\s*%$/.test(value)) return 'pct-loose';
  if (/^[-+]?\d+$/.test(value)) return 'int';
  return /^[-+]?\d*[.,]\d+$/.test(value) ? 'dec' : 'text';
}

function lengthBucket(length: number): string {
  if (length <= 1) return String(length);
  return length <= 3 ? '2-3' : length <= 8 ? '4-8' : '9+';
}

// Value-free counts and shapes observe the stored verdict without changing privacy decisions.
export function sensitivePixelsReasons(
  screen: Screen,
  nodes: readonly NativeNode[],
): string | undefined {
  const stored = privateScreens.get(screen);
  if (stored?.sensitivePixels !== true) return undefined;
  const values = new Set(stored.values);
  const nodeOf = new Map(nodes.map((node) => [node.ref, node]));
  const nodeAt = new Map(nodes.map((node) => [node.index, node]));
  const carriers = new Map<string | undefined, number>();
  const shapes: unknown[][] = [];
  for (const element of screen.elements) {
    const carrier =
      (element.value !== undefined && values.has(element.value)) ||
      ((element.secure || nativeLabelMayBeValue(element)) &&
        element.label !== undefined &&
        values.has(element.label));
    if (!carrier) continue;
    const node = nodeOf.get(element.ref);
    carriers.set(node?.type, (carriers.get(node?.type) ?? 0) + 1);
    const parent = node?.parentIndex === undefined ? undefined : nodeAt.get(node.parentIndex);
    shapes.push([
      shapeType(node?.type),
      labelClass(node?.label),
      valueClass(element.value),
      lengthBucket(element.value?.length ?? 0),
      node?.rect ? Math.round(node.rect.width) : null,
      node?.rect ? Math.round(node.rect.height) : null,
      parent ? shapeType(parent.type) : 'none',
      element.testID ? 1 : 0,
      element.value === undefined
        ? 'label'
        : element.value === node?.value?.trim()
          ? 'native'
          : 'react',
    ]);
  }
  return formatSensitivePixels(
    stored.values.length,
    screen.elements.filter((element) => element.secure).length,
    inputValues(screen).length,
    carriers,
    shapes,
  );
}

export function formatSensitivePixels(
  r1: number,
  secure: number,
  r3: number,
  carriers: Iterable<readonly [string | undefined, number]>,
  allShapes: readonly (readonly unknown[])[] = [],
): string {
  const counts = new Map<string, number>();
  for (const [raw, count] of carriers) {
    const type = raw !== undefined && NATIVE_TYPES.has(raw) ? raw : 'Other';
    counts.set(type, (counts.get(type) ?? 0) + count);
  }
  const types = [...counts].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0));
  let omittedTypes = 0;
  const shapes = allShapes.slice(0, SHAPE_LIMIT);
  const line = () =>
    `sensitive-pixels ${JSON.stringify({
      v: 1,
      r1,
      secure,
      r3,
      types,
      omittedTypes,
      shapes,
      omittedShapes: allShapes.length - shapes.length,
    })}`;
  let text = line();
  while (
    Buffer.byteLength(text, 'utf8') > SENSITIVE_PIXELS_LIMIT &&
    (shapes.length || types.length)
  ) {
    if (shapes.length) shapes.pop();
    else {
      types.pop();
      omittedTypes++;
    }
    text = line();
  }
  return text;
}

export class ObservedPrivacy {
  private listed?: ListedTexts;
  private readonly inputValues = new Set<string>();
  private readonly strictInputValues = new Set<string>();
  private readonly observed = new Set<string>();
  private readonly concealed = new Set<string>();
  private readonly protectedConcealed = new Set<string>();
  private readonly secret = new Set<string>();
  private readonly fieldNames = new Set<string>();
  private readonly reads = new Set<string>();
  private readonly preclassified: string[] = [];
  private readonly filledValues = new Set<string>();
  private readonly provenCodes = new Set<string>();
  private readonly linkCodes = new Set<string>();
  private filled = false;
  private readonly codeRows = new WeakMap<Screen, Element[][]>();
  private readonly codeElements = new WeakSet<Element>();
  private sensitivePixels = false;
  private sensitiveInWindow = false;
  private sensitiveLatest = false;
  private firstLatch?: MediaLatch;
  private windowLatch?: MediaLatch;
  private latestLatch?: MediaLatch;
  private secretWindowLatch?: MediaLatch;
  private secretLatestLatch?: MediaLatch;
  // Fields typed into without a readable value, by any identity ('' is any input); only a seen field can leave.
  private readonly concealedFields = new Set<{
    ids: string[];
    seen: boolean;
    protectedValue: boolean;
  }>();
  private shown: Element[] = [];
  // Why no screen of this run leaves: the kept app may show private text an earlier check learned and this process
  // never saw, the run's own setting says so, a fixture's content may show, or a secure field held a value the app put
  // there, which any later screen may show as plain text.
  private withheldFor?: ScreenWithholdCause;
  private withholdsPictures = false;
  private policyApplied = false;
  private readonly storedIdentities = new Set<string>();
  private typedFields: TypedField[] = [];
  private readonly places = new WeakMap<Element, number>();

  constructor(private readonly typed: readonly string[] = []) {}

  // A continued check cannot mask what it never learned, so every screen counts as private for media and text.
  inheritHistory(): void {
    this.withholdScreens({ cause: 'continued-private', pictures: true });
  }

  // Every screen counts as private: its text, labels and testIDs stay in this process, and with `pictures` so does
  // all media. An inherited history names the cause ahead of any other, whichever is applied first.
  withholdScreens({ cause, pictures }: { cause: ScreenWithholdCause; pictures: boolean }): void {
    if (cause !== 'continued-private') this.policyApplied = true;
    if (this.withheldFor !== 'continued-private') this.withheldFor = cause;
    if (!pictures) return;
    this.withholdsPictures = true;
    // Runtime inputs and fixtures are known before the session opens; a later cause covers more, so it is named.
    const latch: MediaLatch = { reason: this.withheldFor };
    const narrower = (held?: MediaLatch): boolean =>
      held?.reason === 'runtime-input' || held?.reason === 'request-fixture';
    if (narrower(this.firstLatch)) this.firstLatch = latch;
    if (narrower(this.windowLatch)) this.windowLatch = latch;
    if (narrower(this.latestLatch)) this.latestLatch = latch;
    this.mark(latch, true);
  }

  // While screens are withheld a replay or a saved login block acts on identities an earlier walk saved. Output masks
  // them like any app identifier. They stay out of the private set, which also drives resolution and the persisted
  // check, so the step still resolves and a patched save can write them back to the file they came from. They are
  // remembered from the start, since a secure field can withhold the screens in the middle of a run.
  maskStoredIdentities(values: Iterable<string>): void {
    for (const value of values) if (value) this.storedIdentities.add(value);
  }

  get screensWithheld(): boolean {
    return this.withheldFor !== undefined;
  }

  // True for every reason but an inherited history: a saved block's step without a selector may then have had one.
  get policyWithheld(): boolean {
    return this.policyApplied;
  }

  // Why no screen text of this run leaves, for sentences built outside this class; an inherited history names it first.
  get screenWithholdCause(): ScreenWithholdCause | undefined {
    return this.withheldFor;
  }

  // Value-free: whether a check continuing from this one could meet private text it cannot mask. Runtime input
  // values are excluded because the CLI carries those to the next check itself. A secure field reads back as bullets,
  // which hold no private text, so a sign-in that typed only runtime inputs records no history. Bullets this run did
  // not type stand for a value nobody can mask, so they do record it. A read equal to its own field's placeholder names
  // the field when it reads as nothing else and capture proved the field empty; a secure field's label names it when
  // capture proved the label is that field's authored accessibilityLabel.
  // When true, the continued check withholds under continued-private ahead of any runtime-input cause; when false,
  // its runtime inputs alone decide what it withholds.
  get learnedPrivate(): boolean {
    const own = (values: Iterable<string>): boolean =>
      [...values].some(
        (value) => value && !this.inputValues.has(value) && !/^[\s•●]+$/u.test(value),
      );
    const read = (values: Iterable<string>): boolean =>
      own([...values].filter((value) => !this.fieldNames.has(value) || this.reads.has(value)));
    return (
      this.withheldFor === 'continued-private' ||
      this.withheldFor === 'request-fixture' ||
      this.withheldFor === 'unread-secure' ||
      read(this.secret) ||
      read(this.observed) ||
      read(this.concealed) ||
      own(this.provenCodes) ||
      own(this.filledValues) ||
      own(this.typed) ||
      own(this.preclassified)
    );
  }

  // Plan values known before the walk (fills, a configured login block) are typed before anything streams.
  classify(values: readonly string[]): void {
    this.preclassified.push(...values.filter(Boolean));
  }

  classifyInputs(values: readonly string[], strict: readonly string[] = values): void {
    values.filter(Boolean).forEach((value) => this.inputValues.add(value));
    strict.filter(Boolean).forEach((value) => this.strictInputValues.add(value));
    if (this.inputValues.size) this.mark({ reason: 'runtime-input' });
    if (this.strictInputValues.size) this.markSecret({ reason: 'runtime-input' });
  }

  assertInputHashSafe(text: string, values: Iterable<string> = this.inputValues): boolean {
    return !matchPrivate(
      text,
      {
        values: [...values].flatMap((value) =>
          forms(value)
            .flatMap((form) => [form, JSON.stringify(form).slice(1, -1)])
            .map((text) => ({ text, provenance: 'input' as const })),
        ),
      },
      'persisted',
    ).hit;
  }

  // The project's list of private texts. It joins the masking set; what the screens show of it is kept apart, for the
  // publish decision alone.
  listTexts(texts: readonly string[], now?: () => number): void {
    this.listed = texts.length ? new ListedTexts(texts, now) : undefined;
  }

  get hasListed(): boolean {
    return this.listed !== undefined;
  }

  // Every screen read of the walk, whether or not a step goes on to use it.
  watchRead(screen: Screen, line: number): void {
    this.listed?.read(screen, line);
  }

  watchFailedRead(line: number): void {
    this.listed?.failedRead(line);
  }

  // Every snapshot the runner answered, also one that no read keeps.
  watchSnapshot(nodes: readonly unknown[], line?: number): void {
    this.listed?.snapshot(nodes, line);
  }

  watchToasts(answer: ToastAnswer, line?: number): void {
    this.listed?.toasts(answer, line);
  }

  // Whether a look was answered before its toast was read, and no later answer has brought that toast.
  get toastReadOut(): boolean {
    return this.listed?.toastReadOut === true;
  }

  watchFirstLine(line: number, clipStart: number): void {
    this.listed?.firstLine(line, clipStart);
  }

  listedCause(scope: 'run' | 'window'): ListedCause | undefined {
    return this.listed?.cause(scope);
  }

  listedSummary(): ListedSummary | undefined {
    return this.listed?.summary();
  }

  observe(screen: Screen): void {
    this.sensitiveLatest = false;
    this.latestLatch = undefined;
    this.secretLatestLatch = undefined;
    this.shown = screen.elements.filter((element) => !element.offscreen);
    const cause = privateScreens.get(screen)?.cause;
    this.withholdUnreadSecure(screen, cause);
    if (this.withheldFor) {
      if (this.withholdsPictures) this.mark({ reason: this.withheldFor }, true);
      for (const element of screen.elements) withheldIdentifiers.add(element);
    }
    for (const field of this.concealedFields)
      if (this.showing(field.ids)) field.seen = true;
      else if (field.seen) this.concealedFields.delete(field);
    if (this.concealedFields.size > 0)
      this.mark(
        { reason: 'concealed-fill' },
        [...this.concealedFields].some((field) => field.protectedValue),
      );
    if (cause) this.mark(cause);
    this.record(screen);
  }

  // The words beside a short link stand in no known order, so whatever their characters can spell counts.
  private recordCodeRows(screen: Screen, rows: Element[][], besideLink = false): void {
    const boxes = rows.flat();
    const madeOf = (value: string, words: Element[]) =>
      value !== '' && [...value].every((char) => words.some((word) => boxText(word) === char));
    const spelled = (value: string) =>
      besideLink ? madeOf(value, boxes) : rows.some((row) => row.map(boxText).join('') === value);
    for (const value of this.filledValues)
      if (chars(value) < SHORT && spelled(value))
        (besideLink ? this.linkCodes : this.provenCodes).add(value);
    for (const element of screen.elements) {
      const members = boxes.filter((box) => ancestorsOf(box).includes(element));
      const text = element.label || element.value || '';
      const own = text.replace(new RegExp(DIGIT_GAP, 'gu'), '');
      const merged = besideLink
        ? madeOf(own, members)
        : members.length > 0 && own === members.map(boxText).join('');
      const echo = boxes.some(
        (box) => ancestorsOf(element).includes(box) && text === (box.label || box.value || ''),
      );
      if (boxes.includes(element) || echo || merged) this.codeElements.add(element);
    }
    if (rows.length > 0) this.mark({ reason: 'code-row' });
  }

  private record(screen: Screen): void {
    for (const value of privateScreens.get(screen)?.secrets ?? []) this.secret.add(value);
    for (const value of inputValues(screen)) this.observed.add(value);
    for (const value of inputValues(screen, true)) this.concealed.add(value);
    const names = privateScreens.get(screen)?.fieldNames ?? [];
    names.forEach((name) => this.fieldNames.add(name));
    for (const value of [...(privateScreens.get(screen)?.secrets ?? []), ...inputValues(screen)])
      if (!names.includes(value)) this.reads.add(value);
    if (this.filled) {
      const filled = [
        ...this.filledValues,
        ...this.privateSet('durable', false).values.map((value) => value.text),
      ];
      const rows = codeBoxRows(screen, filled);
      const words = wordsBesideShortLink(screen, filled);
      this.codeRows.set(screen, words.length ? [...rows, words] : rows);
      this.recordCodeRows(screen, rows);
      if (words.length) this.recordCodeRows(screen, [words], true);
    }
    for (const element of screen.elements)
      if (element.secure) {
        for (const value of inputPrivacy.get(element)?.values ?? []) this.secret.add(value);
        if (element.value) this.secret.add(element.value);
        if (nativeLabelMayBeValue(element) && element.label) {
          this.secret.add(element.label);
          if (!names.includes(element.label)) this.reads.add(element.label);
        }
      }
    const text = [
      ...screen.visibleText,
      ...(screen.toast?.state === 'shown' || screen.toast?.state === 'pending'
        ? [screen.toast.text, ...(screen.toast.queuedTexts ?? [])]
        : []),
      ...screen.elements
        .filter((element) => !element.offscreen && !element.ref.startsWith('react:'))
        .flatMap((element) => [element.label ?? '', element.value ?? '']),
    ];
    // An echo of a typed or read value withholds pictures; a listed text on screen must not.
    const values = this.privateSet('durable', false);
    const lines = text.map((line) => foldCase(line.normalize('NFC')).text);
    const shownWhole = (value: PrivateValue): boolean => {
      const whole = value.text.trim();
      if (chars(whole) < SHORT) return false;
      const folded = foldCase(whole.normalize('NFC')).text;
      return lines.some((line) => line.includes(folded));
    };
    const matches = (value: PrivateValue): boolean =>
      text.some(
        (line) =>
          matchPrivate(
            line,
            {
              values: [value],
              fragments: values.fragments?.filter((fragment) => fragment === value.text),
            },
            'persisted',
          ).hit,
      ) ||
      (chars(value.text.trim()) < SHORT &&
        forms(value.text).some((form) => text.some((line) => line.includes(form)))) ||
      shownWhole(value);
    const match = values.values.find(matches);
    if (
      text.some((line) => matchPrivate(line, values, 'persisted').hit) ||
      values.values.some(
        (value) =>
          chars(value.text.trim()) < SHORT &&
          forms(value.text).some((form) => text.some((line) => line.includes(form))),
      ) ||
      values.values.some(shownWhole)
    )
      this.mark({ reason: 'echo', ...(match ? { source: match.provenance } : {}) });
    const secret = values.values.find(
      (value) =>
        (['secret', 'code'].includes(value.provenance) ||
          (value.provenance === 'concealed' && this.protectedConcealed.has(value.text)) ||
          (value.provenance === 'input' && this.strictInputValues.has(value.text))) &&
        matches(value),
    );
    if (secret) this.markSecret({ reason: 'echo', source: secret.provenance });
  }

  // For a reading no step acts on. What it shows is as private from now on as after any other reading, but `observe` would
  // count it as a step's, and a concealed field it does not show would no longer hold the media once a login starts the
  // publishable window anew.
  observeBetweenSteps(screen: Screen): void {
    const cause = privateScreens.get(screen)?.cause;
    if (cause) this.mark(cause);
    this.withholdUnreadSecure(screen, cause);
    this.record(screen);
  }

  private withholdUnreadSecure(screen: Screen, cause: MediaLatch | undefined): void {
    if (!this.holdsUnreadSecure(screen) || this.withheldFor === 'continued-private') return;
    // The secure field on this screen stays the first cause named for media.
    if (cause) this.mark(cause);
    this.withholdScreens({ cause: 'unread-secure', pictures: true });
  }

  didFill(value?: string): void {
    this.filled = true;
    if (value) this.filledValues.add(value);
  }

  // Called once a fill's text may have reached the app. The walk observes every screen before it acts on it, so a value
  // the app had already put in the field was counted then, and this record never explains it.
  didTypeInto(value: string, element: Element | undefined, ...names: (string | undefined)[]): void {
    const shared = androidLabel(element);
    const ids = [element?.testID, ...names].filter((id): id is string => !!id && id !== shared);
    const place = element && this.places.get(element);
    if (!ids.length && (!element?.secure || place === undefined)) return;
    const label = authoredLabel(element);
    const known = ids.length
      ? this.typedFields.find((field) => field.ids.some((id) => ids.includes(id)))
      : this.recordWithoutID(place, label, shared);
    if (!known)
      this.typedFields.push({
        ids,
        place,
        androidLabel: shared,
        label,
        values: [value],
        whole: false,
      });
    else {
      known.ids.push(...ids);
      known.place = place;
      // Without a testID an earlier value would explain one of its length that the app fills in later. One testID can
      // stand on several fields, so there every value typed counts.
      known.values = ids.length ? [...known.values, value] : [value];
      // Without a testID, fewer bullets after a whole reading may be the earlier value and not the start of this one.
      known.whole = !ids.length && known.whole;
    }
  }

  // The record of a field without a testID that was typed into before. A second record for it would outnumber the fields
  // on screen and end the proof of every one, so a field that moved after it was emptied is found again by its label.
  private recordWithoutID(place?: number, label?: string, shared?: string): TypedField | undefined {
    const fields = this.typedFields.filter(
      (field) => !field.ids.length && field.androidLabel === shared,
    );
    return (
      fields.find((field) => field.place === place && !namesAnother(field, label)) ??
      fields.find((field) => !field.values.length && field.label === label)
    );
  }

  // A secure field shows a value this run did not type. A field with a testID is explained by typing into that testID.
  // One without is explained only at the place where the run typed, so typing into one never explains its neighbour, and
  // only while every app screen shows it there: a field that emptied, moved or scrolled away is withheld. From the first
  // app screen with fewer secure fields than the run typed into, none of them is explained any more, because the field
  // now at such a place may be another one. Android fields are counted for each accessibilityLabel, since one with
  // another label is no such field. That covers a typed password the app shows, unless that screen has as many other
  // secure fields as the run typed into. With as many fields as before, one that takes the place of a typed one between
  // two reads, with bullets that fit and no label of another field, is still taken for it: without a testID nothing
  // tells them apart.
  private holdsUnreadSecure(screen: Screen): boolean {
    // A part keeps the places its whole screen gave: the walk observes that one first.
    const inputs = screen.part
      ? []
      : screen.elements.filter(
          (element) =>
            !ownTestID(element) &&
            (element.secure || (element.nativeKind ?? element.kind) === 'input'),
        );
    // An Android field without a label keeps its place when a labelled input ahead of it scrolls away. A labelled one
    // does not, because another page may show the same label at another place.
    const unlabelled = inputs.filter((element) => !androidLabel(element));
    const placesOf = (label: string | undefined) => (label ? inputs : unlabelled);
    for (const element of inputs)
      this.places.set(element, placesOf(androidLabel(element)).indexOf(element));
    const wholeApp = screen.front === 'app' && !screen.part;
    const typed = this.typedFields.filter((field) => !field.ids.length);
    if (
      wholeApp &&
      typed.some(
        ({ androidLabel: label }) =>
          inputs.filter((element) => element.secure && androidLabel(element) === label).length <
          typed.filter((field) => field.androidLabel === label).length,
      )
    )
      this.typedFields = this.typedFields.filter((field) => field.ids.length);
    const unread = screen.elements.some((element) => {
      const reading = secureBullets(element);
      const id = ownTestID(element);
      return (
        reading !== undefined &&
        !this.typedFields.some((field) =>
          id
            ? field.ids.includes(id) && explains(field, reading)
            : !field.ids.length &&
              field.place === this.places.get(element) &&
              stillTyped(field, element),
        )
      );
    });
    if (wholeApp)
      for (const field of this.typedFields)
        if (!field.ids.length && !stillTyped(field, placesOf(field.androidLabel)[field.place!]))
          field.values = [];
    return unread;
  }

  observePrivateFill(value: string): void {
    this.secret.add(value);
    this.mark({ reason: 'secure-field' });
  }

  concealFallback(
    value: string,
    protection: boolean | { secure: boolean; protectedValue: boolean } = false,
    ...fields: (string | undefined)[]
  ): void {
    const secure = typeof protection === 'boolean' ? protection : protection.secure;
    const protectedValue = secure || typeof protection === 'boolean' || protection.protectedValue;
    const ids = fields.filter((field): field is string => Boolean(field));
    if (ids.length === 0) ids.push('');
    this.concealedFields.add({ ids, seen: this.showing(ids), protectedValue });
    this.concealed.add(value);
    if (protectedValue) this.protectedConcealed.add(value);
    if (secure) this.secret.add(value);
    this.mark({ reason: 'concealed-fill' }, protectedValue);
  }

  private showing(ids: readonly string[]): boolean {
    return this.shown.some((element) =>
      ids.some((id) =>
        id
          ? element.testID === id || element.label === id
          : element.kind === 'input' || isPrivateInput(element),
      ),
    );
  }

  private mark(
    latch: MediaLatch,
    secret = ['secure-field', 'concealed-fill', 'code-row'].includes(latch.reason),
  ): void {
    this.firstLatch ??= latch;
    this.windowLatch ??= latch;
    this.latestLatch ??= latch;
    this.sensitivePixels = true;
    this.sensitiveInWindow = true;
    this.sensitiveLatest = true;
    if (secret) this.markSecret(latch);
  }

  private markSecret(latch: MediaLatch): void {
    const replaceable = (cause: MediaLatch | undefined): boolean =>
      !cause ||
      cause.reason === 'runtime-input' ||
      (cause.reason === 'echo' && cause.source === 'input');
    if (replaceable(this.secretWindowLatch)) this.secretWindowLatch = latch;
    if (replaceable(this.secretLatestLatch)) this.secretLatestLatch = latch;
  }

  secretWindowLatched(): MediaLatch | undefined {
    return this.secretWindowLatch;
  }

  latched(): MediaLatch | undefined {
    return this.firstLatch;
  }

  windowLatched(): MediaLatch | undefined {
    return this.windowLatch;
  }

  canScreenshot(): boolean {
    return !this.sensitivePixels;
  }

  screenshotLatch(policy?: 'strict' | 'non-strict' | 'undeclared'): MediaLatch | undefined {
    return policy === 'non-strict'
      ? (this.secretWindowLatch ??
          (this.strictInputValues.size ? { reason: 'runtime-input' } : undefined))
      : this.firstLatch;
  }

  // Published media starts here, still showing the latest screen; strict screenshots keep the run-wide flag.
  startWindow(line = 0): void {
    this.listed?.startWindow(line);
    this.sensitiveInWindow = this.sensitiveLatest;
    this.windowLatch = this.latestLatch;
    this.secretWindowLatch = this.secretLatestLatch;
  }

  windowClean(): boolean {
    return !this.sensitiveInWindow;
  }

  // listed false: what the run itself typed or read, for a decision that the project's list must not change.
  privateSet(policy: Policy = 'durable', listed = true): PrivateSet {
    const tagged = (values: Iterable<string>, provenance: Provenance): PrivateValue[] =>
      [...new Set(values)].filter(Boolean).map((text) => ({ text, provenance }));
    // Persisted decisions match slot values whole; fragments only over-mask output.
    const fragmentable = (value: string): boolean =>
      policy !== 'persisted' || !this.inputValues.has(value);
    return {
      fragments: [
        ...[...this.inputValues].filter(fragmentable),
        ...[...this.filledValues].filter(
          (value) =>
            fragmentable(value) &&
            (/^\d{3,}$/u.test(value.replace(new RegExp(DIGIT_GAP, 'gu'), '')) ||
              this.secret.has(value)),
        ),
      ],
      values: [
        ...tagged(listed ? this.provenCodes : [...this.provenCodes, ...this.linkCodes], 'code'),
        ...tagged(this.secret, 'secret'),
        ...tagged(this.concealed, 'concealed'),
        ...tagged(this.inputValues, 'input'),
        ...tagged([...this.typed, ...this.preclassified], 'typed'),
        ...tagged(this.observed, 'observed'),
        // Output masks a code from links like a listed text: a code's mask can cut a word that holds a part of a typed value.
        ...tagged(listed ? [...this.linkCodes, ...(this.listed?.texts ?? [])] : [], 'listed-text'),
      ],
    };
  }

  modelValues(): string[] {
    return [...this.inputValues, ...this.typed, ...this.preclassified, ...this.observed];
  }

  maskForModel(values: readonly string[], source: readonly string[]): ModelMask {
    return modelMask(values, source, this.privateSet(), this.codeElements);
  }

  // A continued check inherits no values and a run that withholds its screens learns none to mask, so any identifier
  // may hold private text.
  redactIdentifier(text: string): string {
    return this.withheldFor ? MASK : matchPrivate(text, this.privateSet(), 'identifier').text;
  }

  redactElementLabel(element: Element, listed = true, policy?: Output): string {
    return this.codeElements.has(element) || isPossibleInput(element)
      ? MASK
      : this.redact(element.label ?? '', listed, policy);
  }

  redactListed(text: string): string {
    const values = (this.listed?.texts ?? []).map((text) => ({
      text,
      provenance: 'listed-text' as const,
    }));
    return matchPrivate(text, { values }, 'durable').text;
  }

  redact(
    text: string,
    listed = true,
    policy: Output = 'durable',
    { ends, ownWords }: Pick<PrivateSet, 'ends' | 'ownWords'> = {},
  ): string {
    const set = { ...this.privateSet('durable', listed), ends, ownWords };
    let now = matchPrivate(text, set, policy).text;
    if (!this.withheldFor || !this.storedIdentities.size) return now;
    const ids = [...this.storedIdentities];
    const stored = ids.map((text) => ({ text, provenance: 'observed' as const }));
    // Too short to mask wherever it occurs, a stored identity is masked where a reason names it: in quotes.
    for (const quoted of ['', ...ids.flatMap((id) => [`"${id}"`, `“${id}”`])]) {
      const [was, later] = [now, new Set<number>()];
      now = quoted
        ? was.replaceAll(quoted, (_, start: number) => {
            for (const at of lineEnds(quoted)) later.add(start + at);
            return quoted[0] + MASK + quoted.at(-1);
          })
        : matchPrivate(was, { fragments: [], values: stored, ends: later }, 'durable').text;
      if (!ends || !later.size) continue;
      // These masks stand in the text as masked before. Its line ends are those that the masks before left, in the same order.
      const left = lineEnds(text).filter((at) => !ends.has(at));
      for (const [i, at] of lineEnds(was).entries()) if (later.has(at)) ends.add(left[i]);
    }
    return now;
  }

  // Masks the log, which comes in pieces, and gives back its finished lines: each as masks over its pieces leave it, or
  // hidden whole. No line is masked in a third way, since the log step reads it again and would miss the words by which it
  // knows a private text. A line in pieces is hidden when it holds private text. Any line is hidden when it shares a listed
  // text with the line before or after it and the log step does not have the words to find that out. Joined is the piece
  // with the letters whole that a cut between two pieces parts: such a line is read in both spellings.
  logMask(): (piece: string, joined?: string, last?: boolean) => string {
    const listed = this.listed?.texts ?? [];
    const kept = (text: string): boolean => redactApiKey(this.redact(text)) === text;
    // The first words of a listed text that the lines before ended with: as they came, as masked, and with whole letters.
    // Gone: the log step does not have the masked ones.
    let [open, seen, wide, gone, raw, own, full, parts] = ['', '', '', false, '', '', '', 0];
    return (piece, joined = piece, last = false) => {
      let [shown, at, next] = ['', 0, 0];
      const ends = new Set<number>();
      const texts = linesOf(this.redact(piece, true, 'durable', { ends }));
      const [lines, whole] = [linesOf(piece), linesOf(joined)];
      for (const [i, line] of lines.entries()) {
        [raw, full, at] = [raw + line, full + (whole[i] ?? ''), at + line.length];
        // A line whose end a mask covers has become one with the next of its write.
        if (i < lines.length - 1 && ends.has(at - 1)) continue;
        const text = texts[next++];
        [own, parts] = [own + text, parts + Number(text !== '')];
        // The log step withholds the whole log at these words. A mask could hide them from it.
        if (/private key/i.test(parts > 1 ? raw : own)) shown += '[private key]';
        if (!last && !/[\n\r]$/.test(line)) break;
        const left = redactApiKey(own);
        const all = lineEdges(open, raw, listed);
        const due = left === raw && seen === open ? all : lineEdges(seen, left, listed);
        const far = full === raw && wide === open ? all : lineEdges(wide, full, listed);
        const [on, first] = gone ? lineEdges('', left, listed) : due;
        const lost = [all, due, far].some(([a, b]) => !on.startsWith(a) || !first.endsWith(b));
        const clear = parts < 2 || (left === raw && kept(raw) && (full === raw || kept(full)));
        shown += lost || !clear ? raw.replace(/\S(?:.*\S)?/g, MASK) : own;
        // The log step drops a line of 64 KiB with its break, and the words with it.
        const dropped = own.split(/[\n\r]/).some((one) => Buffer.byteLength(one) >= 65_535);
        [open, seen, wide, gone] = [all[1], due[1], far[1], lost || !clear || dropped];
        [raw, own, full, parts] = ['', '', '', 0];
      }
      return shown;
    };
  }

  // Beside a SECRET input undeclared personal data cannot be masked by value; TEST-PII runs accept that.
  textWithheld(screen: Screen): string | undefined {
    // An error overlay shows stack frames, paths and interpolated values: only its line count leaves.
    if (screen.devError) return devErrorWithheld(screen.visibleText.length);
    if (concealsScreen(screen)) return SCREEN_TEXT_WITHHELD;
    return this.runTextWithheld();
  }

  // The sentence for every screen of this run. Inherited history and an unread secure value cover more than runtime
  // inputs, so they name the cause when both apply; the run's setting is named only when nothing else withholds the text.
  runTextWithheld(): string | undefined {
    if (this.withheldFor === 'continued-private') return CONTINUED_SCREEN_TEXT_WITHHELD;
    if (this.withheldFor === 'unread-secure') return UNREAD_SECURE_SCREEN_TEXT_WITHHELD;
    if (this.strictInputValues.size) return INPUT_SCREEN_TEXT_WITHHELD;
    if (this.withheldFor === 'request-fixture') return FIXTURE_SCREEN_TEXT_WITHHELD;
    if (this.withheldFor === 'run-policy') return POLICY_SCREEN_TEXT_WITHHELD;
  }

  screenText(screen: Screen): string[] {
    const withheld = this.textWithheld(screen);
    if (withheld) return [withheld];
    const rows = this.codeRows.get(screen) ?? [];
    const first = new Set(rows.map((row) => row[0]));
    const represented = new Set<string>();
    const projected: string[] = [];
    const set = this.privateSet();
    for (const element of screen.elements) {
      if (
        element.offscreen ||
        element.ref.startsWith('react:') ||
        element.kind === 'image' ||
        (element.kind === 'other' && !this.codeElements.has(element) && !hasPlainViewWords(element))
      )
        continue;
      if (element.label) represented.add(element.label);
      if (element.value) represented.add(element.value);
      if (isPossibleInput(element) && element.value !== undefined)
        represented.add(
          `${element.label ?? element.placeholder ?? element.testID ?? 'input'}: ${element.value}`,
        );
      if (this.codeElements.has(element)) {
        if (first.has(element)) projected.push('[code]');
        continue;
      }
      const mirrored = labelIsValue(element, set);
      const label = mirrored
        ? MASK
        : (element.label ?? element.placeholder ?? element.testID ?? 'input');
      const text =
        isPossibleInput(element) && element.value !== undefined
          ? `${label}: ${MASK}`
          : mirrored
            ? MASK
            : element.label;
      if (text) projected.push(this.redact(text));
    }
    return [
      ...projected,
      ...screen.visibleText
        .filter((text) => !represented.has(text))
        .map((text) => this.redact(text)),
    ];
  }
}

export interface ModelMask {
  tokens: string[];
  apply(text: string): string;
  applyPlanLine(text: string): string;
  describeElement(element: Element, render: (element: Element) => string): string;
}

export function modelMask(
  values: readonly string[],
  source: readonly string[],
  set: PrivateSet = { values: [] },
  codeElements = new WeakSet<Element>(),
): ModelMask {
  const unique = [
    ...new Set([...values, ...set.values.map((value) => value.text)].filter(Boolean)),
  ];
  let prefix = TOKEN_NAME;
  while (source.some((text) => text.includes(`[${prefix}_`))) prefix += '_';
  const owner = (value: string): string => value.trim().normalize('NFC');
  const owners = [...new Set(unique.map(owner))];
  const tokens = owners.map((_, i) => `[${prefix}_${i + 1}]`);
  const replacements = new Map(
    unique.flatMap((value) =>
      forms(value).map((form) => [form, tokens[owners.indexOf(owner(value))]]),
    ),
  );
  const listed = new Set(set.values.map((value) => value.text));
  const all: PrivateSet = {
    ...set,
    values: [
      ...set.values,
      ...unique
        .filter((value) => !listed.has(value))
        .map((text) => ({ text, provenance: 'observed' as const })),
    ],
  };
  // Tokens already in the text are shielded by digit-free placeholders so no value rule rewrites them.
  const guard = (i: number): string => String.fromCharCode(0xe001, 0xe100 + i, 0xe001);
  const maskText = (text: string): string => {
    const opaque = tokens.filter((token) => text.includes(token));
    let guarded = text;
    opaque.forEach((token, i) => (guarded = guarded.split(token).join(guard(i))));
    const masked = matchPrivate(
      guarded,
      all,
      'model',
      (match) => replacements.get(match) ?? replacements.get(match.trim()),
    ).text;
    return opaque.reduce((out, token, i) => out.split(guard(i)).join(token), masked);
  };
  return {
    tokens: [...new Set(values.filter(Boolean).map((value) => replacements.get(value)!))],
    apply: maskText,
    applyPlanLine: (text) =>
      projectPlanLine(
        text,
        {
          ...all,
          values: all.values.map((entry) =>
            ['secret', 'code', 'listed-text'].includes(entry.provenance)
              ? entry
              : { ...entry, provenance: 'typed' as const },
          ),
        },
        'model',
        (value) => replacements.get(value),
      ).text,
    describeElement: (element, render) => {
      if (codeElements.has(element)) return 'box (hidden)';
      const shown = isPossibleInput(element)
        ? {
            ...element,
            value: element.value === undefined ? undefined : MASK,
            label: labelIsValue(element, all) ? MASK : element.label,
          }
        : element;
      const testID = element.testID;
      if (!testID) return maskText(render(shown));
      const placeholder = '';
      const rendered = render({ ...shown, testID: placeholder });
      const masked = maskText(rendered);
      if (rendered.split(placeholder).length !== 2 || masked.split(placeholder).length !== 2)
        return maskText(render(shown));
      const identifier = matchPrivate(testID, all, 'identifier').hit ? MASK : testID;
      return masked.replace(placeholder, () => identifier);
    },
  };
}

export function maskValues(text: string, values: readonly string[]): string {
  return matchPrivate(
    text,
    { values: values.filter(Boolean).map((value) => ({ text: value, provenance: 'typed' })) },
    'durable',
  ).text;
}
