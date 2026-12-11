import {
  ancestorsOf,
  behindPresentedModal,
  contributesLiteralText,
  elementFrame,
  isWindow,
  keyboardCoversElement,
  type Element,
  type Screen,
} from './screen.js';
import { oversizedView } from './resolve.js';

export type LiteralVerdict = 'pass' | 'unsure' | 'fail';

export interface LiteralEvidence {
  verdict: LiteralVerdict;
  // The occurrence was a merged accessibility label, not painted text.
  label?: true;
  // A failed literal whose text a node carries: why that node was not counted.
  nearMiss?: LiteralNearMiss;
}

export type LiteralNearMiss = 'not-visible' | 'not-literal-kind';

export function literalTextProjection(screen: Screen): Screen {
  if (screen.keyboardVisible === false || screen.uncoveredText === undefined) return screen;
  return {
    ...screen,
    elements: screen.elements.filter((e) => !keyboardCoversElement(e)),
    visibleText: screen.uncoveredText,
    paintedText: screen.uncoveredText,
    labelText: screen.uncoveredLabelText,
  };
}

// One rule for literal checks, quoted waits, scroll-until and replay text waits.
export function literalEvidence(
  screen: Screen,
  text: string,
  match: 'contains' | 'equals',
): LiteralEvidence {
  const hit = (line: string) => (match === 'contains' ? line.includes(text) : line === text);
  const projected = literalTextProjection(screen);
  if (projected.visibleText.some(hit)) return { verdict: 'pass' };
  if (projected.labelText?.some(hit)) return { verdict: 'pass', label: true };
  if (screen.unresolvedText?.some(hit)) return { verdict: 'unsure' };
  // Absence is proven only by a complete native snapshot.
  if ((screen.captureCoverage?.native ?? screen.coverage?.native) !== 'complete')
    return { verdict: 'unsure' };
  const nearMiss = nearMissOf(screen, hit);
  return nearMiss ? { verdict: 'fail', nearMiss } : { verdict: 'fail' };
}

// Used only to explain a terminal miss. This never contributes evidence to a decision.
export function soleKeyboardLiteralMiss(
  screen: Screen,
  text: string,
  match: 'contains' | 'equals',
  otherwiseCovered: (element: Element) => boolean,
): boolean {
  const keyboard = screen.keyboardFrame;
  if (
    !text ||
    screen.front !== 'app' ||
    screen.devError ||
    screen.renderError ||
    screen.keyboardVisible !== true ||
    !keyboard ||
    literalEvidence(screen, text, match).verdict !== 'fail'
  )
    return false;
  const hit = (line: string) => (match === 'contains' ? line.includes(text) : line === text);
  const carriers = screen.elements.filter((element) => element.label && hit(element.label));
  const [element] = carriers;
  if (
    carriers.length !== 1 ||
    element.label !== text ||
    element.ref.startsWith('react:') ||
    element.offscreen ||
    element.visibilityEvidence !== 'visible' ||
    (element.kind === 'input' && element.value !== undefined) ||
    !contributesLiteralText(element) ||
    !keyboardCoversElement(element)
  )
    return false;
  const frame = elementFrame(element);
  if (!frame || !(frame.width > 0 && frame.height > 0)) return false;
  const x = frame.x + frame.width / 2;
  const y = frame.y + frame.height / 2;
  const containsCentre = (rect: NonNullable<ReturnType<typeof elementFrame>>) =>
    x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
  const window = ancestorsOf(element).find(isWindow);
  // Android app window roots arrive in ascending layer order. The synthetic IME is separate.
  const windowIndex = window ? screen.elements.indexOf(window) : -1;
  const higherWindowMayCover = screen.elements.slice(windowIndex + 1).some((other) => {
    if (!isWindow(other)) return false;
    const bounds = elementFrame(other);
    return !bounds || !(bounds.width > 0 && bounds.height > 0) || containsCentre(bounds);
  });
  if (
    !containsCentre(keyboard) ||
    higherWindowMayCover ||
    behindPresentedModal(screen, element) ||
    otherwiseCovered(element)
  )
    return false;
  const unprojected = [...(screen.paintedText ?? screen.visibleText), ...(screen.labelText ?? [])];
  const matches = unprojected.filter(hit);
  return matches.length === 1 && matches[0] === text;
}

// Prefer the node one fact kept out: literal text not visible, then visible text of another kind.
function nearMissOf(screen: Screen, hit: (line: string) => boolean): LiteralNearMiss | undefined {
  const carriers = screen.elements.filter((e) => !!e.label && hit(e.label));
  const hidden = (e: Screen['elements'][number]) => e.visibilityEvidence === 'offscreen';
  if (carriers.some((e) => hidden(e) && e.kind !== 'other')) return 'not-visible';
  if (carriers.some((e) => !hidden(e) && e.kind === 'other')) return 'not-literal-kind';
  return carriers.some(hidden) ? 'not-visible' : undefined;
}

// Why one read could not prove absence. Each keeps the check from passing on that read.
export type AbsenceCause =
  // Something other than the app is in front, so the app's screen is not what was read.
  | 'front'
  // The native snapshot was not complete, or the text sits on a frame whose visibility is unresolved.
  | 'incomplete'
  // A node still carries the text or testID but is not shown: outside the visible area, under the keyboard,
  // hidden in place, hidden from accessibility, or known only to React.
  | 'mounted'
  // The intended screen's anchor is not in the app's native tree on this read.
  | 'anchor';

// How a present target was found, so a failure says which kind of node showed it.
export type AbsenceMatch = 'text' | 'label' | 'testID';

export type AbsenceEvidence =
  | { verdict: 'absent' }
  | { verdict: 'present'; via: AbsenceMatch }
  | { verdict: 'unsure'; cause: AbsenceCause };

// The positive line an absence check is scoped by, as the walker reads it on each absence read.
export type AbsenceAnchor =
  | { kind: 'wait'; quoted: string; exact?: 'id' | 'text' }
  | { kind: 'check'; text: string };

// A native node in view: React-only hosts carry no frame the user sees. A frame longer than its clip is offscreen by
// its centre, yet shown once it fills half the clip, the rule a Wait uses, so a returning tall card fails the check.
const shownElement = (element: Element): boolean =>
  !element.ref.startsWith('react:') &&
  (element.offscreen
    ? !!oversizedView(element)?.inView
    : (element.visibilityEvidence ?? 'visible') === 'visible') &&
  element.hiddenInView === undefined &&
  !keyboardCoversElement(element);

// The anchor only scopes the read to a screen, so a native node scrolled out of view still counts; a React-only
// host does not, since a screen kept mounted under another one carries it too.
export function anchorMounted(screen: Screen, anchor: AbsenceAnchor): boolean {
  const native = screen.elements.filter((e) => !e.ref.startsWith('react:'));
  if (anchor.kind === 'check')
    return (
      literalEvidence(screen, anchor.text, 'contains').verdict === 'pass' ||
      native.some((e) => e.label?.includes(anchor.text))
    );
  return (
    (anchor.exact !== 'text' && native.some((e) => e.testID === anchor.quoted)) ||
    (anchor.exact !== 'id' &&
      (literalEvidence(screen, anchor.quoted, 'equals').verdict === 'pass' ||
        native.some((e) => e.label === anchor.quoted)))
  );
}

// iOS leaves a subtree hidden from accessibility out of its native tree; only React's per-host text still has it.
// Without complete per-host text the hidden subtree is unread, so it is unknown whether one carries the target.
// A complete read can still mark one host's text unsupported (animated text, unknown styles): that host is unread.
// React records only whether a host has an authored accessibility label, not its words, so a hidden host with one,
// or without that fact, is unread too. A nested text run (RCTVirtualText) never carries a label of its own.
function hiddenReactCarrier(screen: Screen, text: string): 'carrier' | 'none' | 'unknown' {
  const evidence = screen.reactHostEvidence;
  const typography = evidence?.typography;
  if (!evidence?.complete || !typography?.complete) return 'unknown';
  let unread = false;
  for (const [index, host] of evidence.hosts.entries()) {
    if (host.hidden !== true) continue;
    if (host.testID === text) return 'carrier';
    const node = typography.nodes[index];
    let words = node?.text;
    // A nested run's words live in the block of the host that owns it.
    if (words?.kind === 'inline') words = typography.nodes[words.ownerHostIndex]?.text;
    if (words?.kind === 'block' && words.content.includes(text)) return 'carrier';
    if (words?.kind === 'unsupported') unread = true;
    if (node?.hostType !== 'RCTVirtualText' && node?.accessibility?.authoredLabel !== 'absent')
      unread = true;
  }
  return unread ? 'unknown' : 'none';
}

// One read's evidence for `✓ "X" is not on screen`: the literal check's rule inverted, widened to every node that
// carries X. Absence needs a complete native read of the app, its anchor mounted, and no carrier of X anywhere in
// the captured tree, whatever its kind, visibility or the keyboard over it.
export function absenceEvidence(
  screen: Screen,
  text: string,
  anchor?: AbsenceAnchor,
  // An installed release build exposes no React evidence; its documented limit is the native tree alone.
  react: 'required' | 'unavailable' = 'required',
): AbsenceEvidence {
  if (screen.front !== 'app') return { verdict: 'unsure', cause: 'front' };
  const unscoped = anchor !== undefined && !anchorMounted(screen, anchor);
  const present = (via: AbsenceMatch): AbsenceEvidence =>
    unscoped ? { verdict: 'unsure', cause: 'anchor' } : { verdict: 'present', via };
  const literal = literalEvidence(screen, text, 'contains');
  if (literal.verdict === 'pass') return present(literal.label ? 'label' : 'text');
  const byId = screen.elements.filter((e) => e.testID === text);
  if (byId.some(shownElement)) return present('testID');
  const byLabel = screen.elements.filter((e) => e.label?.includes(text));
  if (byLabel.some(shownElement)) return present('label');
  if (literal.verdict === 'unsure') return { verdict: 'unsure', cause: 'incomplete' };
  const painted = [...(screen.paintedText ?? screen.visibleText), ...(screen.labelText ?? [])];
  const hidden = react === 'required' ? hiddenReactCarrier(screen, text) : 'none';
  if (
    byId.length > 0 ||
    byLabel.length > 0 ||
    painted.some((line) => line.includes(text)) ||
    hidden === 'carrier'
  )
    return { verdict: 'unsure', cause: 'mounted' };
  if (hidden === 'unknown') return { verdict: 'unsure', cause: 'incomplete' };
  if (unscoped) return { verdict: 'unsure', cause: 'anchor' };
  return { verdict: 'absent' };
}
