import { validInputName } from './inputs.js';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import yaml from 'yaml';
import {
  captureOwnedActionWriteContext,
  ownedActionPathIdentityMatches,
  splitYaml,
  resolveActionPath,
  type CorpusScope,
} from '../domain/action-store.js';
import { parseM7Header, serializeM7Header } from '../domain/reusable-action.js';
import { atomicWriter } from '../domain/atomic-writer.js';
import type { Block, Item, RequiredApp } from './plan.js';
import type { DrawStyle } from '../domain/stroke-path.js';
import {
  isPersonStep,
  normalizedSlug,
  parseKeyboardStep,
  parseStepDeclaration,
  slugify,
} from './plan.js';
import type { LedgerRow, Selector } from './ledger.js';
import { answersFromFixture } from './request-faults.js';
import { WAIT_BUDGET_MS } from './timing.js';
import { type PrivateSet, matchPrivate, planLineBody, projectPlanLine } from './privacy.js';

export type BlockPlatform = 'ios' | 'android';

export interface StoredStep {
  raw: string;
  // A request fault step, a restart line and an Open link step are never stored (serializeBlock refuses them).
  kind: Exclude<Item['kind'], 'request-fault' | 'app-restart' | 'link'>;
  selector?: Selector;
  double?: true;
  text?: string;
  input?: string;
  sensitivity?: 'non-secret';
  alwaysRetype?: true;
  direction?: 'down' | 'up' | 'left' | 'right';
  until?: Selector;
  style?: DrawStyle;
  action?: 'accept' | 'dismiss';
  timeoutMs?: number;
  absent?: true;
}

// scrollUntilVisible names the side the content comes from, as the plan does.
const UNTIL_DIRECTIONS = { UP: 'up', DOWN: 'down', LEFT: 'left', RIGHT: 'right' } as const;

export interface StoredBlock {
  header: { appId: string; plan: string; planHash: string; platform: BlockPlatform };
  steps: StoredStep[];
}

export function loginStepsAllowed(steps: StoredStep[]): steps is (StoredStep & {
  kind: Exclude<StoredStep['kind'], 'keyboard-enter' | 'keyboard-hide'>;
})[] {
  return steps.every(
    (step) =>
      step.kind !== 'keyboard-enter' &&
      step.kind !== 'keyboard-hide' &&
      !(step.kind === 'wait' && isPersonStep(planLineBody(step.raw))),
  );
}

// A saved check that kept its text is found on screen by that text; any other is the model's to judge.
export const literalCheck = (step: StoredStep): boolean => step.text !== undefined;

export class BlockWriteError extends Error {
  constructor(
    readonly code: 'BLOCK_SLUG_COLLISION' | 'BLOCK_WRITE_REFUSED',
    message: string,
  ) {
    super(`${code}: ${message}`);
  }
}

const quote = (value: string): string =>
  yaml.stringify(value, { defaultStringType: 'QUOTE_DOUBLE', lineWidth: 0 }).trimEnd();

const selectorYaml = (selector: Selector): string =>
  selector.id !== undefined
    ? `{ id: ${quote(selector.id)} }`
    : `{ text: ${quote(selector.text!)} }`;

const KEYBOARD_ENTER_MARKER = '# qaren: keyboard-enter';
const KEYBOARD_HIDE_MARKER = '# qaren: keyboard-hide';
const RESERVED_KEYBOARD_MARKER = /^\s*#\s*qaren:\s*keyboard/i;
const DRAW_MARKER = /^# qaren: draw (sign|line) (id|text) ("(?:[^"\\]|\\.)*")$/;
const keyboardEnterComment = Symbol();
const keyboardHideComment = Symbol();

function commandsFor(item: Item, selector: Selector | undefined, platform: BlockPlatform) {
  switch (item.kind) {
    case 'press':
      return [`- ${item.double ? 'doubleTapOn' : 'tapOn'}: ${selectorYaml(selector!)}`];
    case 'fill':
      return [
        `- tapOn: ${selectorYaml(selector!)}`,
        `- inputText: ${item.input !== undefined ? `{ input: ${quote(item.input)}${item.sensitivity ? ', sensitivity: "non-secret"' : ''} }` : quote(item.text)}`,
      ];
    case 'scroll':
      if (item.until)
        return [
          `- scrollUntilVisible: { element: ${selectorYaml(selector!)}, direction: ${item.direction.toUpperCase()} }`,
        ];
      return [item.direction === 'up' ? '- swipe: { direction: DOWN }' : '- scroll'];
    case 'wait':
      return [
        `- extendedWaitUntil: { visible: ${selectorYaml(selector!)}, timeout: ${item.timeoutMs ?? WAIT_BUDGET_MS} }`,
      ];
    case 'back':
      return [platform === 'android' ? '- back' : '# qaren: back'];
    case 'keyboard-enter':
      return [KEYBOARD_ENTER_MARKER];
    case 'keyboard-hide':
      return [KEYBOARD_HIDE_MARKER];
    case 'dialog':
      return [`# qaren: dialog ${item.action}`];
    case 'echo':
      return [`# qaren: echo ${item.input}`];
    // Never a tapOn: a replay must rebuild the draw item so its strokes go out once, through the
    // same proof as a walk.
    case 'draw':
      return [
        `# qaren: draw ${item.style} ${
          selector!.id !== undefined
            ? `id ${quote(selector!.id)}`
            : `text ${quote(selector!.text!)}`
        }`,
      ];
    case 'request-fault':
      throw new Error('a request fault step is refused before serialization');
    case 'app-restart':
      throw new Error('a restart line is refused before serialization');
    case 'link':
      throw new Error('an Open link step is refused before serialization');
    case 'field':
      return ['# qaren: field'];
    case 'check':
      if (!item.literal) return [];
      return [
        `- ${item.absent ? 'assertNotVisible' : 'assertVisible'}: { text: ${quote(item.text)} }`,
      ];
  }
}

const needsSelector = (item: Item): boolean =>
  item.kind === 'press' ||
  item.kind === 'fill' ||
  item.kind === 'wait' ||
  item.kind === 'draw' ||
  (item.kind === 'scroll' && item.until !== undefined);

export function persistedItemHit(
  item: Item,
  selector: Selector | undefined,
  privateSet: PrivateSet,
): boolean {
  return (
    projectPlanLine(item.raw, privateSet, 'persisted').hit ||
    [
      ...(item.kind === 'fill'
        ? [item.input ?? item.text]
        : item.kind === 'echo'
          ? [item.input]
          : item.kind === 'field'
            ? [item.target.quoted ?? '']
            : item.kind === 'check' && item.literal
              ? [item.text]
              : []),
      selector?.id ?? selector?.text ?? '',
    ].some((text) => matchPrivate(text, privateSet, 'persisted').hit)
  );
}

// The canonical saved plan holds only the # title, the requires app line, block titles and raw plan lines, each checked like a block file.
export function recipeMarkdown(
  title: string | undefined,
  blocks: readonly Block[],
  privateSet: PrivateSet,
  requiredApp?: RequiredApp,
): { slug: string; markdown: string } | { unsavable: string } {
  // A link can carry a token, and a recipe holds the author's lines whole. First, because its
  // hidden values would name a typed value as the reason.
  if (blocks.some((block) => block.items.some((item) => item.kind === 'link')))
    return { unsavable: 'contains an Open link step' };
  const withheld = { unsavable: 'contains a protected plan-typed value' };
  const hit = (text: string): boolean => matchPrivate(text, privateSet, 'persisted').hit;
  if (
    (title !== undefined && hit(title)) ||
    (requiredApp !== undefined && hit(requiredApp.raw)) ||
    blocks.some(
      (block) =>
        hit(block.title) ||
        hit(block.slug) ||
        block.items.some((item) => persistedItemHit(item, undefined, privateSet)),
    )
  )
    return withheld;
  // The plan needs its fixture file, which a recipe does not carry.
  if (
    blocks.some((block) =>
      block.items.some((item) => item.kind === 'request-fault' && answersFromFixture(item.fault)),
    )
  )
    return { unsavable: 'contains an Answer step' };
  let slug: string;
  try {
    slug = slugify(title ?? blocks[0].title);
  } catch {
    return withheld;
  }
  if (hit(slug)) return withheld;
  const lines = title !== undefined ? [`# ${title}`, '', '## QA'] : ['## QA'];
  if (requiredApp) lines.push('', requiredApp.raw);
  for (const block of blocks)
    lines.push('', `### ${block.title}`, ...block.items.map((i) => i.raw));
  const admission = [
    title ?? '',
    requiredApp?.raw ?? '',
    ...blocks.flatMap((block) => [block.title, ...block.items.map((i) => planLineBody(i.raw))]),
  ].join('\n');
  return matchPrivate(admission, { values: privateSet.values }, 'persisted').hit
    ? withheld
    : { slug, markdown: `${lines.join('\n')}\n` };
}

export function serializeBlock(
  block: Block,
  rows: readonly Pick<LedgerRow, 'block' | 'line' | 'outcome' | 'selector' | 'reactCoverage'>[],
  meta: { appId: string; platform: BlockPlatform },
  privateSet: PrivateSet = { values: [] },
  // The run withholds testIDs and labels, so a step without a selector may have had one.
  screenWithheld = false,
): { yaml: string } | { unsavable: string } {
  const gap = rows.find((row) => row.reactCoverage !== undefined);
  if (gap) return { unsavable: `line ${gap.line}: React coverage ${gap.reactCoverage}` };
  const protectedContent = (texts: string[]): boolean =>
    texts.some((text) => matchPrivate(text, privateSet, 'persisted').hit);
  const withheld = { unsavable: 'contains a protected plan-typed value' };
  if (protectedContent([meta.appId, block.slug, block.title])) return withheld;
  const lines = [
    yaml.stringify({ appId: meta.appId }, { lineWidth: 0 }).trimEnd(),
    '---',
    serializeM7Header({ id: block.slug, intent: block.title, status: 'active', appId: meta.appId }),
    `# plan: ${block.slug}`,
    `# planHash: ${block.planHash}`,
    `# platform: ${meta.platform}`,
    '',
  ];
  for (const item of block.items) {
    if (
      (item.kind === 'keyboard-enter' || item.kind === 'keyboard-hide') &&
      meta.platform !== 'android'
    )
      return { unsavable: 'a keyboard action requires an Android block' };
    // A fault rule shapes the app's requests for the rest of a walk, which a stored block cannot replay.
    if (item.kind === 'request-fault')
      return { unsavable: `line ${item.line}: a request fault step is not saved in a block` };
    // A replay sends the step in front of the line without knowing that a restart follows it.
    if (item.kind === 'app-restart')
      return { unsavable: `line ${item.line}: a restart of the app is not saved in a block` };
    if (item.kind === 'link')
      return { unsavable: `line ${item.line}: an Open link step is not saved in a block` };
    let selector: Selector | undefined;
    if (needsSelector(item)) {
      const passed = rows.filter(
        (row) => row.block === block.slug && row.line === item.line && row.outcome === 'pass',
      );
      selector = passed[passed.length - 1]?.selector;
      if (!selector)
        return {
          unsavable:
            // A quoted Wait: true for a visible and a hidden-in-place pass alike, and value-free (it decides on no
            // row text). A phrase Wait keeps today's text: its visible target has no testID or label.
            screenWithheld || (item.kind === 'wait' && item.target.quoted !== undefined)
              ? `line ${item.line}: this ${item.kind === 'wait' ? 'Wait' : 'step'} stored no selector: its target has no testID or label, or privacy withholds it as a protected value`
              : item.kind === 'wait' || item.kind === 'scroll'
                ? `line ${item.line}: the visible target has no testID or label to store`
                : `line ${item.line}: element has no testID or label`,
        };
    }
    if (persistedItemHit(item, selector, privateSet)) return withheld;
    lines.push(`# ${item.raw}`, ...commandsFor(item, selector, meta.platform));
  }
  const serialized = `${lines.join('\n')}\n`;
  const admission = lines
    .map((line) => (line.startsWith('# ') ? `# ${planLineBody(line.slice(2))}` : line))
    .join('\n');
  return matchPrivate(admission, { values: privateSet.values }, 'persisted').hit
    ? withheld
    : { yaml: serialized };
}

function selectorFrom(value: unknown): Selector | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  const record = value as Record<string, unknown>;
  if (keys.length !== 1) return undefined;
  if (keys[0] === 'id' && typeof record.id === 'string') return { id: record.id };
  if (keys[0] === 'text' && typeof record.text === 'string') return { text: record.text };
  return undefined;
}

type Command =
  | Record<string, unknown>
  | string
  | typeof keyboardEnterComment
  | typeof keyboardHideComment;

function parseCommand(line: string): Command | undefined {
  let parsed: unknown;
  try {
    parsed = yaml.parse(line);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length !== 1) return undefined;
  const command = parsed[0] as unknown;
  if (typeof command === 'string') return command;
  if (!command || typeof command !== 'object' || Object.keys(command).length !== 1)
    return undefined;
  return command as Record<string, unknown>;
}

function only(value: unknown, keys: string[]): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, i) => key === [...keys].sort()[i])
    ? (value as Record<string, unknown>)
    : undefined;
}

// Map one item's commands back onto a stored step; anything not written by serializeBlock is invalid.
function storedStep(
  raw: string,
  commands: Command[],
  platform: BlockPlatform,
): StoredStep | undefined {
  const [first, second] = commands;
  const map = (command: Command | undefined, key: string): unknown =>
    command && typeof command === 'object' && key in command ? command[key] : undefined;
  const body = planLineBody(raw);
  const keyboard = parseKeyboardStep(body);
  if (keyboard || commands.includes(keyboardEnterComment)) {
    return platform === 'android' &&
      body !== raw &&
      keyboard &&
      'kind' in keyboard &&
      commands.length === 1 &&
      first === keyboardEnterComment
      ? { raw, kind: 'keyboard-enter' }
      : undefined;
  }
  const declared = parseStepDeclaration(body);
  const hide = !!declared && !('refuse' in declared) && declared.kind === 'keyboard-hide';
  if (hide || commands.includes(keyboardHideComment))
    return hide &&
      platform === 'android' &&
      body !== raw &&
      commands.length === 1 &&
      first === keyboardHideComment
      ? { raw, kind: 'keyboard-hide' }
      : undefined;
  if (
    declared &&
    !('refuse' in declared) &&
    (declared.kind === 'request-fault' ||
      declared.kind === 'app-restart' ||
      declared.kind === 'link')
  )
    return undefined;
  const echo =
    declared && !('refuse' in declared) && declared.kind === 'echo' ? declared : undefined;
  const field = declared && !('refuse' in declared) && declared.kind === 'field';
  if (field || commands.includes('#field'))
    return field && commands.length === 1 && first === '#field'
      ? { raw, kind: 'field' }
      : undefined;
  if (commands.length === 0) return echo ? undefined : { raw, kind: 'check' };
  if (commands.length === 1 && typeof first === 'string' && first.startsWith('#echo '))
    return echo?.input === first.slice(6) ? { raw, kind: 'echo', input: echo.input } : undefined;
  if (commands.length === 1 && first === 'scroll')
    return { raw, kind: 'scroll', direction: 'down' };
  if (commands.length === 1 && first === 'back') return { raw, kind: 'back' };
  if (commands.length === 1 && first === '#back') return { raw, kind: 'back' };
  if (commands.length === 1 && typeof first === 'string' && first.startsWith('#draw ')) {
    const draw = DRAW_MARKER.exec(`# qaren: ${first.slice(1)}`);
    let value: unknown;
    try {
      value = draw ? yaml.parse(draw[3]!) : undefined;
    } catch {
      return undefined;
    }
    if (
      !draw ||
      typeof value !== 'string' ||
      !value ||
      !declared ||
      'refuse' in declared ||
      declared.kind !== 'draw' ||
      declared.style !== draw[1]
    )
      return undefined;
    return {
      raw,
      kind: 'draw',
      style: declared.style,
      selector: draw[2] === 'id' ? { id: value } : { text: value },
    };
  }
  if (commands.length === 1 && (first === '#dialog accept' || first === '#dialog dismiss'))
    return { raw, kind: 'dialog', action: first === '#dialog accept' ? 'accept' : 'dismiss' };
  const tap = selectorFrom(map(first, 'tapOn'));
  const double =
    !!declared && !('refuse' in declared) && declared.kind === 'press' && declared.double;
  // The stored gesture must be the one the plan line names: a single tap never replays a Double tap line.
  if (commands.length === 1 && tap)
    return double ? undefined : { raw, kind: 'press', selector: tap };
  const doubleTap = selectorFrom(map(first, 'doubleTapOn'));
  if (commands.length === 1 && doubleTap)
    return double ? { raw, kind: 'press', selector: doubleTap, double: true } : undefined;
  const typed = map(second, 'inputText');
  const alwaysRetype =
    declared && !('refuse' in declared) && declared.kind === 'fill' && declared.alwaysRetype
      ? { alwaysRetype: true as const }
      : {};
  if (
    commands.length === 2 &&
    tap &&
    typeof typed === 'string' &&
    !(
      declared &&
      !('refuse' in declared) &&
      declared.kind === 'fill' &&
      declared.input !== undefined
    )
  )
    return { raw, kind: 'fill', selector: tap, text: typed, ...alwaysRetype };
  const slot = only(typed, ['input']) ?? only(typed, ['input', 'sensitivity']);
  if (commands.length === 2 && tap && validInputName(slot?.input)) {
    if (
      !declared ||
      'refuse' in declared ||
      declared.kind !== 'fill' ||
      declared.input !== slot.input ||
      (slot.sensitivity !== undefined && slot.sensitivity !== 'non-secret') ||
      declared.sensitivity !== slot.sensitivity
    )
      return undefined;
    return {
      raw,
      kind: 'fill',
      selector: tap,
      input: slot.input,
      ...alwaysRetype,
      ...(declared.sensitivity ? { sensitivity: declared.sensitivity } : {}),
    };
  }
  if (commands.length !== 1) return undefined;
  const swipe = only(map(first, 'swipe'), ['direction']);
  if (swipe?.direction === 'DOWN') return { raw, kind: 'scroll', direction: 'up' };
  const until = only(map(first, 'scrollUntilVisible'), ['element', 'direction']);
  const untilSelector = selectorFrom(until?.element);
  const untilDirection =
    typeof until?.direction === 'string' && Object.hasOwn(UNTIL_DIRECTIONS, until.direction)
      ? UNTIL_DIRECTIONS[until.direction as keyof typeof UNTIL_DIRECTIONS]
      : undefined;
  if (untilSelector && untilDirection)
    return {
      raw,
      kind: 'scroll',
      direction: untilDirection,
      until: untilSelector,
    };
  const wait = only(map(first, 'extendedWaitUntil'), ['visible', 'timeout']);
  const waitSelector = selectorFrom(wait?.visible);
  const limit =
    declared && !('refuse' in declared) && declared.kind === 'wait' ? declared : undefined;
  if (waitSelector && wait!.timeout === (limit?.timeoutMs ?? WAIT_BUDGET_MS))
    return {
      raw,
      kind: 'wait',
      selector: waitSelector,
      ...(limit?.timeoutMs !== undefined ? { timeoutMs: limit.timeoutMs } : {}),
    };
  const assert = selectorFrom(map(first, 'assertVisible'));
  if (assert?.text !== undefined) return { raw, kind: 'check', text: assert.text };
  const absent = selectorFrom(map(first, 'assertNotVisible'));
  if (absent?.text !== undefined) return { raw, kind: 'check', text: absent.text, absent: true };
  return undefined;
}

export function readBlock(text: string): StoredBlock | { invalid: string } {
  const { topSection, headerLines, bodyLines } = splitYaml(text);
  const rest = [...headerLines, ...bodyLines];
  const blank = rest.findIndex((line) => !line.trim());
  if (blank < 0) return { invalid: 'the header is not followed by a blank line' };
  if (
    [...topSection.split('\n'), ...rest.slice(0, blank)].some((line) =>
      RESERVED_KEYBOARD_MARKER.test(line),
    )
  )
    return { invalid: 'a keyboard action marker must follow its authored step' };
  let top: unknown;
  try {
    top = yaml.parse(topSection);
  } catch {
    return { invalid: 'the appId section is not valid YAML' };
  }
  const header = parseM7Header(rest.slice(0, blank).join('\n'));
  const appId = only(top, ['appId'])?.appId;
  if (
    typeof appId !== 'string' ||
    !header?.plan ||
    !header.planHash ||
    (header.platform !== 'ios' && header.platform !== 'android')
  )
    return { invalid: 'the header does not name an appId, plan, planHash and platform' };
  const platform = header.platform;
  const steps: StoredStep[] = [];
  let open: { raw: string; commands: Command[] } | undefined;
  const close = (): boolean => {
    if (!open) return true;
    const step = storedStep(open.raw, open.commands, platform);
    if (!step) return false;
    steps.push(step);
    return true;
  };
  for (const line of rest.slice(blank + 1)) {
    if (!line.trim()) continue;
    if (RESERVED_KEYBOARD_MARKER.test(line)) {
      const comment =
        line === KEYBOARD_ENTER_MARKER
          ? keyboardEnterComment
          : line === KEYBOARD_HIDE_MARKER
            ? keyboardHideComment
            : undefined;
      if (!comment || !open) return { invalid: 'unexpected keyboard action marker' };
      open.commands.push(comment);
      continue;
    }
    const marker =
      /^# qaren: (back|dialog (?:accept|dismiss)|echo [A-Z][A-Z0-9_]{0,31}|field)$/.exec(line) ??
      (DRAW_MARKER.test(line) ? [line, line.slice('# qaren: '.length)] : null);
    if (marker && open) {
      open.commands.push(`#${marker[1]}`);
      continue;
    }
    if (line.startsWith('# ')) {
      if (!close()) return { invalid: `the commands under "${open!.raw}" are not canonical` };
      open = { raw: line.slice(2), commands: [] };
      continue;
    }
    const command = line.startsWith('- ') && open ? parseCommand(line) : undefined;
    if (!command) return { invalid: `unexpected line: ${line.slice(0, 80)}` };
    open!.commands.push(command);
  }
  if (!close()) return { invalid: `the commands under "${open!.raw}" are not canonical` };
  return {
    header: {
      appId,
      plan: header.plan,
      planHash: header.planHash,
      platform,
    },
    steps,
  };
}

// A replay needs one stored step per plan item, in order, of the same kind.
export function storedMatches(block: Block, stored: StoredBlock): boolean {
  return (
    stored.steps.length === block.items.length &&
    block.items.every((item, i) => {
      const step = stored.steps[i];
      if (step.raw !== item.raw || step.kind !== item.kind) return false;
      if (item.kind === 'check')
        return item.literal
          ? step.text === item.text && !!step.absent === !!item.absent
          : !step.text;
      if (item.kind === 'fill')
        return (
          step.text === item.text &&
          step.input === item.input &&
          step.sensitivity === item.sensitivity &&
          step.alwaysRetype === item.alwaysRetype
        );
      if (item.kind === 'scroll')
        return step.direction === item.direction && !!step.until === !!item.until;
      if (item.kind === 'press') return step.double === item.double;
      if (item.kind === 'dialog') return step.action === item.action;
      if (item.kind === 'echo') return step.input === item.input;
      if (item.kind === 'draw') return step.style === item.style;
      return true;
    })
  );
}

// Reads the saved block without following a symlink at the file itself.
function readOwnedFile(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') throw new BlockWriteError('BLOCK_WRITE_REFUSED', `${path} is a symlink`);
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile())
      throw new BlockWriteError('BLOCK_WRITE_REFUSED', `${path} is not a regular file`);
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

export function loadBlock(appRoot: string, slug: string, scope?: CorpusScope): string | null {
  const path = resolveActionPath(appRoot, slug, scope);
  return path ? readOwnedFile(path) : null;
}

// Replay only a block exactly as serializeBlock writes it, so a patch rewrites nothing before line k.
export function storedFits(
  block: Block,
  stored: StoredBlock,
  text: string,
  meta: { appId: string; platform: BlockPlatform },
): boolean {
  if (!storedMatches(block, stored)) return false;
  const rows: LedgerRow[] = block.items.map((item, i) => {
    const selector = stored.steps[i].selector ?? stored.steps[i].until;
    return {
      block: block.slug,
      line: item.line,
      text: item.raw,
      attempt: 1,
      kind: item.kind === 'check' ? 'check' : 'step',
      resolvedBy: 'exact',
      t: 0,
      outcome: 'pass',
      ...(selector ? { selector } : {}),
    };
  });
  const again = serializeBlock(block, rows, meta);
  return 'yaml' in again && again.yaml === text;
}

export function writeBlock(
  appRoot: string,
  slug: string,
  text: string,
  scope?: CorpusScope,
): 'written' | 'unchanged' {
  const { filePath: canonicalPath, identity } = captureOwnedActionWriteContext(
    appRoot,
    slug,
    scope,
  );
  const owned = (): void => {
    if (!ownedActionPathIdentityMatches(identity))
      throw new BlockWriteError(
        'BLOCK_WRITE_REFUSED',
        `${dirname(canonicalPath)} changed during the write`,
      );
  };
  return atomicWriter.withLock(canonicalPath, () => {
    owned();
    const path = resolveActionPath(appRoot, slug, scope) ?? canonicalPath;
    const existing = readOwnedFile(path);
    if (existing === text) return 'unchanged';
    const previous = existing !== null ? parseM7Header(existing) : null;
    const incoming = parseM7Header(text);
    if (
      existing !== null &&
      (previous?.plan !== slug ||
        !incoming ||
        normalizedSlug(previous.intent) !== normalizedSlug(incoming.intent))
    )
      throw new BlockWriteError(
        'BLOCK_SLUG_COLLISION',
        `${path} already holds an action that is not this plan block`,
      );
    const tmp = `${path}.tmp-${process.pid}`;
    try {
      const fd = openSync(
        tmp,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o644,
      );
      try {
        writeFileSync(fd, text);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      owned();
      renameSync(tmp, path);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
    return 'written';
  });
}
