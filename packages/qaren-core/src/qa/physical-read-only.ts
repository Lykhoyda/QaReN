import type { Block, Item } from './plan.js';
import type { ActResult } from './walker.js';
import type { InteractionPolicy } from './interaction-policy.js';

/**
 * On a physical iPhone QaReN only reads the screen: it sends no gesture or text, answers no system
 * prompt and taps no in-app decline. The one opening is navigation-only mode with at least one listed
 * testID, which adds taps on those testIDs, scrolls and Go back; text and prompts stay closed. This
 * module names that policy once for the plan, the walk's device adapters and recovery. Pure.
 */

// Lines that only read the screen; an echo declares where an input is expected and sends nothing.
const READ_KINDS: ReadonlySet<Item['kind']> = new Set(['check', 'wait', 'echo']);

export const PHYSICAL_PLAN_NEXT_STEP =
  'on a physical iPhone keep only quoted checks, waits and person steps in the plan';

export const physicalNavigation = (policy: InteractionPolicy | undefined): boolean =>
  policy?.mode === 'navigation-only' && policy.targets.size > 0;

// The line number alone names the line: its text can hold a value the run must not print.
export function physicalPlanRefusal(
  blocks: readonly Block[],
  policy?: InteractionPolicy,
): { code: 'INSTALLED_APP_UNSUPPORTED'; message: string } | undefined {
  // The plan was already held to the mode's own closed set.
  if (physicalNavigation(policy)) return undefined;
  const acting = blocks.flatMap((block) => block.items).find((item) => !READ_KINDS.has(item.kind));
  return acting
    ? {
        code: 'INSTALLED_APP_UNSUPPORTED',
        message: `plan line ${acting.line} would act on the app, and QaReN only reads a physical iPhone's screen; ${PHYSICAL_PLAN_NEXT_STEP}`,
      }
    : undefined;
}

export const IOS_OWNER_PROMPT_MESSAGE =
  "a system prompt only the iPhone's owner may answer is open; QaReN left it for the owner";

export const IOS_OWNER_PROMPT_REFUSAL = {
  code: 'IOS_OWNER_PROMPT_PRESENT',
  message: IOS_OWNER_PROMPT_MESSAGE,
} as const;

/**
 * Ends the walk wherever it stands: the phone's runner refuses every later command while the prompt
 * is open, so a retry or a recovery could only wait it out or answer it. Named an abort so every
 * catch on the way rethrows it, as the input privacy refusal does.
 */
export class OwnerPromptStop extends Error {
  readonly code = IOS_OWNER_PROMPT_REFUSAL.code;
  constructor() {
    super(IOS_OWNER_PROMPT_MESSAGE);
    this.name = 'AbortError';
  }
}

export function isOwnerPromptReply(error: unknown): boolean {
  if (error instanceof OwnerPromptStop) return true;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === IOS_OWNER_PROMPT_REFUSAL.code) return true;
  return error instanceof Error && error.message.startsWith(`${IOS_OWNER_PROMPT_REFUSAL.code}:`);
}

// What a phone's walk gets for any tap, fill, scroll, Go back or prompt answer: nothing was sent.
export function physicalReadOnlyAct(): ActResult {
  return {
    ok: false,
    proven: false,
    executed: false,
    mutation: 'none',
    error: "IOS_PHYSICAL_READ_ONLY: QaReN only reads a physical iPhone's screen; nothing was sent",
  };
}
