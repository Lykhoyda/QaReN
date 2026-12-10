import { ancestorsOf, appAlertKind, elementFrame, type Element, type Screen } from './screen.js';

// An app alert is the app's own iOS alert or action sheet; its actions are the buttons it holds.
// A stack is the app alerts open at once; identical stacked alerts show only the front one's nodes.

// The only labels a "Dismiss the alert" or "Accept the alert" line may press without naming them.
export const ACKNOWLEDGEMENT_LABELS: readonly string[] = [
  'OK',
  'Close',
  'Dismiss',
  'Got it',
  'Done',
  'Continue',
];

export type AppAlertGap = 'front' | 'single-action' | 'acknowledgement' | 'outcome';

// Value-free: kinds, counts and gap words only, never a label, message or frame.
export interface AppAlertFacts {
  kind: 'alert' | 'action-sheet';
  actions?: number;
  stack?: number;
  missing: AppAlertGap[];
}

// The tap reply's open app alert counts, read just before the tap and once the count settled after it.
export interface AppAlertCounts {
  before?: number;
  after?: number;
}

interface FrontAlert {
  alert: Element;
  kind: 'alert' | 'action-sheet';
  actions: Element[];
}

const nearestAlert = (element: Element): Element | undefined =>
  ancestorsOf(element).find((ancestor) => appAlertKind(ancestor) !== undefined);

const actionsOf = (alert: Element, screen: Screen): Element[] =>
  screen.elements.filter((e) => e.kind === 'button' && nearestAlert(e) === alert);

const frameKey = (element: Element): string => JSON.stringify(elementFrame(element) ?? null);

// Alerts listed whole on one screen are one front alert only when they read the same, action for action.
const sameAlert = (a: FrontAlert, b: FrontAlert): boolean =>
  a.kind === b.kind &&
  a.alert.label === b.alert.label &&
  frameKey(a.alert) === frameKey(b.alert) &&
  a.actions.length === b.actions.length &&
  a.actions.every(
    (action, i) =>
      action.label === b.actions[i].label && frameKey(action) === frameKey(b.actions[i]),
  );

// The app alert in front of the app, or undefined when none is on screen or several differ.
export function frontAppAlert(screen: Screen): FrontAlert | 'several' | undefined {
  // A system dialog's root Alert node shares the alert type; the capture puts it in front as `dialog`.
  if (screen.front !== 'app') return undefined;
  const open = screen.elements
    .filter((e) => appAlertKind(e) !== undefined && !e.offscreen)
    .filter((alert) => !ancestorsOf(alert).some((a) => appAlertKind(a) !== undefined))
    .map((alert) => ({ alert, kind: appAlertKind(alert)!, actions: actionsOf(alert, screen) }));
  if (!open.length) return undefined;
  return open.every((other) => sameAlert(open[0], other)) ? open[0] : 'several';
}

// The one action of the front app alert, when the element is it; a press on it answers the alert.
export function soleAlertAction(element: Element, screen: Screen): boolean {
  const front = frontAppAlert(screen);
  return (
    typeof front === 'object' &&
    front.kind === 'alert' &&
    front.actions.length === 1 &&
    front.actions[0] === element
  );
}

// Any action of an app alert or action sheet in front of the app: a tap on it may close the alert.
export function inAppAlert(element: Element, screen: Screen): boolean {
  return screen.front === 'app' && nearestAlert(element) !== undefined;
}

// What a dialog line may press in an app alert: its one acknowledgement action, or why not.
export function appAlertAnswer(
  screen: Screen,
): { action: Element } | { refuse: AppAlertFacts; label?: string } | undefined {
  const front = frontAppAlert(screen);
  if (front === undefined) return undefined;
  if (front === 'several') return { refuse: { kind: 'alert', missing: ['front'] } };
  const facts = { kind: front.kind, actions: front.actions.length };
  if (front.kind !== 'alert' || front.actions.length !== 1)
    return { refuse: { ...facts, missing: ['single-action'] } };
  const [action] = front.actions;
  if (action.disabled || !action.hittable || action.offscreen)
    return { refuse: { ...facts, missing: ['single-action'] } };
  if (action.label === undefined || !ACKNOWLEDGEMENT_LABELS.includes(action.label))
    return { refuse: { ...facts, missing: ['acknowledgement'] }, label: action.label };
  return { action };
}

// Whether the app alert in front on `after` reads the same as the one in front on `before`.
export function sameFrontAppAlert(before: Screen, after: Screen): boolean {
  const pressed = frontAppAlert(before);
  const front = frontAppAlert(after);
  return typeof pressed === 'object' && typeof front === 'object' && sameAlert(pressed, front);
}

// Whether a press on an app alert's action closed exactly that alert. Equal depth is never closed, so
// an identical alert taking the pressed one's place cannot pass by resemblance; any other drop is unknown.
// The runner reads its count at the first drop after the tap, so a drop of one proves the pressed alert
// closed whatever came to the front afterwards, such as a system prompt or a follow-up alert.
export function appAlertPressOutcome(
  after: Screen,
  counts: AppAlertCounts | undefined,
): { outcome: 'closed' | 'still-open' | 'unknown'; remaining?: number } {
  if (counts?.before !== undefined && counts.after !== undefined) {
    if (counts.after === counts.before) return { outcome: 'still-open' };
    if (counts.after !== counts.before - 1) return { outcome: 'unknown' };
    return { outcome: 'closed', remaining: counts.after };
  }
  // Without the runner's counts only an empty app screen proves the one alert closed.
  if (after.front !== 'app') return { outcome: 'unknown' };
  return frontAppAlert(after) !== undefined
    ? { outcome: 'unknown' }
    : { outcome: 'closed', remaining: 0 };
}
