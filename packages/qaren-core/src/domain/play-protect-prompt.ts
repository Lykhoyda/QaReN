/**
 * Google Play Protect's "Send app for a security check?" prompt, as QaReN meets it while it installs
 * its own runner on an Android device: Android holds `adb install` until the device's package
 * verifier answers, and the verifier waits for this prompt. These are the rules for recognising the
 * prompt and for the one control QaReN may press, "Don't send". Pure: the adb adapter is
 * runners/play-protect-guard.ts. Nothing here reads or keeps the prompt's own text.
 */

export const PLAY_STORE_PACKAGE = 'com.android.vending';
export const PROMPT_ACTIVITY = 'PlayProtectDialogsActivity';
export const PLAY_PROTECT_REFUSAL = 'ANDROID_PLAY_PROTECT_PROMPT';
// Distinct prompt windows QaReN meets on one device in one run before it stops.
export const MAX_PROMPTS = 4;

// Google's fixed labels for this prompt's buttons, never app text. The press needs the decline and at
// least one send control in the same Play Store window; Play Store view ids are not distinct.
export const DECLINE_LABELS: readonly string[] = [
  "Don't send",
  'Don’t send',
  "DON'T SEND",
  'DON’T SEND',
];
const DECLINES = new Set(DECLINE_LABELS);
export const PLAY_PROTECT_SEND_LABELS: readonly string[] = [
  'Send',
  'SEND',
  'Send this time',
  'SEND THIS TIME',
  'Always send unknown apps',
  'ALWAYS SEND UNKNOWN APPS',
];
const SEND_LABELS = new Set(PLAY_PROTECT_SEND_LABELS);

export type FocusRead =
  | { state: 'none' }
  | { state: 'unreadable' }
  | { state: 'window'; token: string; packageName?: string; activity?: string };

// One `dumpsys window` focus line: `mCurrentFocus=Window{<token> u<user> <package>/<activity>}`.
export function parseFocusedWindow(output: string): FocusRead {
  const line = output.split(/\r?\n/).find((l) => l.includes('mCurrentFocus='));
  if (line === undefined) return { state: 'unreadable' };
  if (/mCurrentFocus=null(?:\s|$)/.test(line)) return { state: 'none' };
  const window = /mCurrentFocus=Window\{([0-9a-f]+) u\d+ ([^}]*)\}/.exec(line);
  if (!window) return { state: 'unreadable' };
  const component = /^([A-Za-z][\w.]*)\/([\w.$]+)$/.exec(window[2].trim());
  if (!component) return { state: 'window', token: window[1] };
  const cls = component[2];
  return {
    state: 'window',
    token: window[1],
    packageName: component[1],
    activity: cls.slice(cls.lastIndexOf('.') + 1),
  };
}

export function isPlayProtectPrompt(
  focus: FocusRead,
): focus is { state: 'window'; token: string; packageName: string; activity: string } {
  return (
    focus.state === 'window' &&
    focus.packageName === PLAY_STORE_PACKAGE &&
    focus.activity === PROMPT_ACTIVITY
  );
}

export interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface DumpNode {
  index: number;
  parent?: number;
  text: string;
  packageName: string;
  clickable: boolean;
  enabled: boolean;
  bounds?: Bounds;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(value: string): string {
  return value.replace(/&(#\d+|amp|lt|gt|quot|apos);/g, (_, entity: string) => {
    if (entity.startsWith('#')) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    return ENTITIES[entity];
  });
}

function parseBounds(raw: string | undefined): Bounds | undefined {
  const match = raw && /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(raw);
  if (!match) return undefined;
  const [left, top, right, bottom] = match.slice(1).map(Number);
  return { left, top, right, bottom };
}

// The `uiautomator dump` XML of the active window, flattened in document order; undefined when it is not one.
export function parseUiDump(xml: string): DumpNode[] | undefined {
  if (!/<hierarchy\b/.test(xml)) return undefined;
  const nodes: DumpNode[] = [];
  const open: number[] = [];
  for (const tag of xml.matchAll(/<node\b((?:[^>"]|"[^"]*")*?)(\/?)>|<\/node>/g)) {
    if (tag[0] === '</node>') {
      if (open.pop() === undefined) return undefined;
      continue;
    }
    const attrs = new Map<string, string>();
    for (const attr of tag[1].matchAll(/([\w:-]+)="([^"]*)"/g)) attrs.set(attr[1], decode(attr[2]));
    const node: DumpNode = {
      index: nodes.length,
      ...(open.length ? { parent: open[open.length - 1] } : {}),
      text: attrs.get('text') ?? '',
      packageName: attrs.get('package') ?? '',
      clickable: attrs.get('clickable') === 'true',
      enabled: attrs.get('enabled') === 'true',
      bounds: parseBounds(attrs.get('bounds')),
    };
    nodes.push(node);
    if (tag[2] !== '/') open.push(node.index);
  }
  return open.length === 0 ? nodes : undefined;
}

function isWithin(node: DumpNode, ancestor: number, nodes: readonly DumpNode[]): boolean {
  for (let at = node.parent; at !== undefined; at = nodes[at].parent)
    if (at === ancestor) return true;
  return false;
}

// The node that carries a control's label: the control itself, else its one text-bearing descendant.
function controlLabel(control: DumpNode, nodes: readonly DumpNode[]): DumpNode | undefined {
  if (control.text) return control;
  const texts = nodes.filter((n) => n.text && isWithin(n, control.index, nodes));
  return texts.length === 1 ? texts[0] : undefined;
}

function contains(bounds: Bounds | undefined, x: number, y: number): boolean {
  return (
    bounds !== undefined &&
    x >= bounds.left &&
    x < bounds.right &&
    y >= bounds.top &&
    y < bounds.bottom
  );
}

export type UnprovenReason =
  | 'unreadable'
  | 'not-play-store'
  | 'no-decline'
  | 'ambiguous-decline'
  | 'no-send'
  | 'no-bounds'
  | 'shared-point';

// `label` is where the "Don't send" text sits: the device reads it again there just before the press,
// and presses its centre (`x`, `y`), which lies inside the decline control.
export type DeclineDecision =
  | { kind: 'press'; x: number; y: number; label: Bounds }
  | { kind: 'unproven'; reason: UnprovenReason };

/**
 * Where to press "Don't send", or why QaReN cannot be certain. Every node must belong to the Play
 * Store; exactly one enabled control is labelled "Don't send"; at least one other is a send control,
 * which proves this is the send-for-a-check prompt and not another Play Protect dialog; and the press
 * point inside the decline control lies in no other control.
 */
export function declineTarget(nodes: readonly DumpNode[] | undefined): DeclineDecision {
  const unproven = (reason: UnprovenReason): DeclineDecision => ({ kind: 'unproven', reason });
  if (!nodes || nodes.length === 0) return unproven('unreadable');
  if (nodes.some((n) => n.packageName !== PLAY_STORE_PACKAGE)) return unproven('not-play-store');
  const controls = nodes.filter((n) => n.clickable && n.enabled);
  const labelled = controls.map((node) => ({ node, label: controlLabel(node, nodes) }));
  const declines = labelled.filter((c) => c.label !== undefined && DECLINES.has(c.label.text));
  // Device-side, the label is checked across the whole window: a second one anywhere is ambiguous.
  if (nodes.filter((n) => DECLINES.has(n.text)).length > 1) return unproven('ambiguous-decline');
  if (declines.length === 0) return unproven('no-decline');
  if (declines.length > 1) return unproven('ambiguous-decline');
  if (!labelled.some((c) => c.label !== undefined && SEND_LABELS.has(c.label.text)))
    return unproven('no-send');
  const target = declines[0].node;
  const bounds = target.bounds;
  const label = declines[0].label!.bounds;
  const safe = (b: Bounds) =>
    [b.left, b.top, b.right, b.bottom].every((n) => Number.isSafeInteger(n));
  if (
    !bounds ||
    !label ||
    !safe(bounds) ||
    !safe(label) ||
    label.left < 0 ||
    label.top < 0 ||
    label.right <= label.left ||
    label.bottom <= label.top
  )
    return unproven('no-bounds');
  const { x, y } = labelCentre(label);
  if (!contains(bounds, x, y)) return unproven('no-bounds');
  // Only a container of the decline control may share its point; a control inside it may not.
  const sameControl = (n: DumpNode) => n.index === target.index || isWithin(target, n.index, nodes);
  if (controls.some((n) => !sameControl(n) && contains(n.bounds, x, y)))
    return unproven('shared-point');
  return { kind: 'press', x, y, label };
}

// The press point: the centre of the label, computed the same way on the device (integer halves).
export function labelCentre(label: Bounds): { x: number; y: number } {
  return {
    x: Math.floor((label.left + label.right) / 2),
    y: Math.floor((label.top + label.bottom) / 2),
  };
}

export type PlayProtectRefusalReason = 'unproven' | 'not-closed' | 'press-refused' | 'repeated';

type PressedReason = 'press-refused' | 'not-closed';
export type PlayProtectWindow = { ordinal: number; attempted?: PressedReason };

// One walk process owns this registry for the whole run, shared by the install guard and the walk.
const windowsByDevice = new Map<string, Map<string, PlayProtectWindow>>();

export function enterPlayProtectWindow(serial: string, token: string): PlayProtectWindow {
  let windows = windowsByDevice.get(serial);
  if (!windows) windowsByDevice.set(serial, (windows = new Map()));
  let window = windows.get(token);
  if (window?.attempted) throw new PlayProtectPromptError(window.attempted);
  if (!window) {
    if (windows.size >= MAX_PROMPTS) throw new PlayProtectPromptError('repeated');
    windows.set(token, (window = { ordinal: windows.size + 1 }));
  }
  return window;
}

// Spent before the press leaves: an unconfirmed press never earns a second one.
export function reservePlayProtectPress(window: PlayProtectWindow): void {
  if (window.attempted) throw new PlayProtectPromptError(window.attempted);
  window.attempted = 'press-refused';
}

export function clearPlayProtectWindowsForTest(): void {
  windowsByDevice.clear();
}

const REASON_TEXT: Record<PlayProtectRefusalReason, string> = {
  unproven:
    'QaReN could not prove which control of the prompt is "Don\'t send" (another language, layout or kind of Play Protect prompt, or the device could not be read), so it pressed nothing',
  'not-closed':
    'QaReN pressed "Don\'t send" once and the prompt stayed in front; it did not press again',
  'press-refused':
    'the device did not confirm QaReN\'s press on "Don\'t send"; it did not press again and pressed nothing else',
  repeated: `more than ${MAX_PROMPTS} prompts came in one run; QaReN stopped answering them`,
};

export class PlayProtectPromptError extends Error {
  readonly code = PLAY_PROTECT_REFUSAL;
  constructor(readonly reason: PlayProtectRefusalReason) {
    super(
      `${PLAY_PROTECT_REFUSAL}: a Google Play Protect prompt to send an app for a security check was in front while QaReN prepared its device runner, and Android waits for its answer; ${REASON_TEXT[reason]}`,
    );
    this.name = 'PlayProtectPromptError';
  }
}

// The refusal's text without its code, which the result line already carries; undefined for any other error.
export function playProtectRefusalText(message: string): string | undefined {
  const prefix = `${PLAY_PROTECT_REFUSAL}: `;
  return message.startsWith(prefix) ? message.slice(prefix.length) : undefined;
}
