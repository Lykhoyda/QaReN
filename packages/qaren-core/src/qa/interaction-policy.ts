import type { DISPATCH_ACTIONS } from './diagnostics.js';
import type { BlockPlatform } from './blocks.js';
import { planLineText } from './open-link.js';
import type { Block, Item, RefusedLine } from './plan.js';
import { ancestorsOf, nativeTypeOf, type Element, type Screen } from './screen.js';

/**
 * Navigation-only mode: the closed set of inputs QaReN may send to an app whose data and purchases
 * are real. Anything not named here is refused, so a new step or dispatch kind starts out refused.
 * The walker's mutate() enforces it; the plan is checked against it before any device work. Pure.
 */
export type InteractionPolicy =
  | { mode: 'full' }
  | { mode: 'navigation-only'; targets: ReadonlySet<string> };

export const FULL_INTERACTION: InteractionPolicy = { mode: 'full' };

export const navigationOnly = (targets: readonly string[]): InteractionPolicy => ({
  mode: 'navigation-only',
  targets: new Set(targets),
});

export const PLAN_NOT_NAVIGATION_ONLY = 'PLAN_NOT_NAVIGATION_ONLY';
export const PLAN_NOT_NAVIGATION_ONLY_MESSAGE =
  'the plan has lines navigation-only mode does not run';
export const NAVIGATION_ONLY_ANDROID =
  'navigation-only mode is not available on Android in this version';
export const NAVIGATION_ONLY_DIALOG = {
  refuse: 'NAVIGATION_ONLY_DIALOG',
  reason:
    'a system dialog is in front; navigation-only mode answers no dialog; nothing was sent to it',
} as const;
export const INTERACTION_POLICY_VIOLATION = 'INTERACTION_POLICY_VIOLATION';

export const NO_TYPING = 'navigation-only mode types nothing';
export const NO_DIALOG_ANSWER = 'navigation-only mode answers no dialog';
export const NO_KEYBOARD_ACTION = 'navigation-only mode runs no keyboard step';
export const NO_DOUBLE_TAP = 'navigation-only mode sends no double tap';
export const NO_PERSON_STEP = 'navigation-only mode asks no person to act';
export const UNLISTED_TARGET = 'this Tap target is not a listed navigation target';
export const NOT_NAVIGATION = 'navigation-only mode does not run this kind of step';

// Fixed words: neither the line nor the target's text appears in them. Widening the list is the
// app owner's decision, so the advice never tells the reader to add a target themselves.
export const NAVIGATION_ONLY_REPAIRS: Readonly<Record<string, string>> = {
  [NO_TYPING]: 'remove the step; navigation-only mode cannot type',
  [NO_DIALOG_ANSWER]: 'remove the step and answer the dialog on the device by hand before the run',
  [NO_KEYBOARD_ACTION]: 'remove the step',
  [NO_DOUBLE_TAP]: 'use a single Tap on a listed navigation target, or remove the step',
  [NO_PERSON_STEP]: 'remove the step and have the person act before the run',
  [UNLISTED_TARGET]:
    "ask the app's owner whether this control only navigates; if it does, they add its testID to installedApp.navigationTargets in the config",
  [NOT_NAVIGATION]: 'remove the step',
};

export function admitItem(policy: InteractionPolicy, item: Item): { refuse: string } | undefined {
  if (policy.mode === 'full') return undefined;
  switch (item.kind) {
    case 'wait':
      // QaReN cannot limit what a person taps while the run waits for them.
      return item.person === undefined ? undefined : { refuse: NO_PERSON_STEP };
    case 'check':
    case 'field':
    case 'scroll':
    case 'back':
      return undefined;
    case 'press':
      if (item.double) return { refuse: NO_DOUBLE_TAP };
      return item.target.quoted !== undefined &&
        policy.targets.has(item.target.quoted) &&
        item.declared === undefined
        ? undefined
        : { refuse: UNLISTED_TARGET };
    case 'fill':
    case 'echo':
      return { refuse: NO_TYPING };
    case 'dialog':
      return { refuse: NO_DIALOG_ANSWER };
    case 'keyboard-enter':
    case 'keyboard-hide':
      return { refuse: NO_KEYBOARD_ACTION };
    default:
      return { refuse: NOT_NAVIGATION };
  }
}

export function admitDispatch(
  policy: InteractionPolicy,
  item: Item,
  kind: (typeof DISPATCH_ACTIONS)[number],
  owner: 'step' | 'recovery',
  platform: BlockPlatform | undefined,
): boolean {
  if (policy.mode === 'full') return true;
  if (owner !== 'step' || admitItem(policy, item)) return false;
  switch (kind) {
    case 'press':
      return item.kind === 'press' || (item.kind === 'back' && platform === 'ios');
    case 'scroll':
      return item.kind === 'scroll' || item.kind === 'press';
    case 'back':
      // On iOS Go back is a proven press on the back control, never the runner's own gesture.
      return item.kind === 'back' && platform !== 'ios';
    case 'dismiss-keyboard':
      return true;
    default:
      return false;
  }
}

export function navigationOnlyRefusals(
  blocks: readonly Block[],
  policy: InteractionPolicy,
): RefusedLine[] {
  return blocks
    .flatMap((block) => block.items)
    .flatMap((item) => {
      const refused = admitItem(policy, item);
      return refused
        ? [
            {
              line: item.line,
              text: planLineText(item),
              reason: refused.refuse,
            },
          ]
        : [];
    });
}

export const TARGET_NOT_TEST_ID = {
  reason:
    'the control found carries this name as its label, not as its testID; navigation-only mode taps testIDs only; nothing was sent',
  suggestion:
    "ask the app's owner for the control's testID; if it only navigates, they list that testID in installedApp.navigationTargets and the plan taps it",
} as const;

// A quoted name also matches a label, and a label such as Continue can sit on any control.
export const listedTestID = (
  policy: InteractionPolicy,
  item: Item & { kind: 'press' },
  element: Element | undefined,
): boolean =>
  policy.mode === 'full' ||
  (element?.testID !== undefined &&
    element.testID === item.target.quoted &&
    policy.targets.has(element.testID));

export const NO_BACK_CONTROL = {
  reason: 'no single back control is on screen; nothing was sent',
  suggestion:
    "ask the app's owner for the back control's testID; if it only navigates, they list it in installedApp.navigationTargets and the plan taps it",
} as const;

// UIKit names its own back button BackButton and draws it inside the navigation bar.
export function iosBackControl(screen: Screen): Element | undefined {
  const found = screen.elements.filter(
    (element) =>
      element.testID === 'BackButton' &&
      nativeTypeOf(element) === 'Button' &&
      ancestorsOf(element).some((ancestor) => nativeTypeOf(ancestor) === 'NavigationBar'),
  );
  return found.length === 1 ? found[0] : undefined;
}
