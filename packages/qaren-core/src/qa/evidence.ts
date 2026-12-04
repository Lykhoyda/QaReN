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
