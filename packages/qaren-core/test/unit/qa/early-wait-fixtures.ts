// A Tap whose message is gone before the next Wait looks. Screens are native lists put through the real
// join; the walk runs on one virtual clock on which every capture and settle read takes time.
import type { QaDispatchContext } from '../../../dist/domain/qa-dispatch.js';
import { captureScreen } from '../../../dist/qa/capture.js';
import type { LedgerRow } from '../../../dist/qa/ledger.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import {
  join,
  screenSignature,
  type DigestEntry,
  type NativeNode,
  type Screen,
} from '../../../dist/qa/screen.js';
import {
  runPlan,
  type ActResult,
  type BlockStore,
  type WalkerDeps,
} from '../../../dist/qa/walker.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

export const WORDS = 'Reminder set for 9:00';
export const TOAST_ID = 'reminder-toast';

const PHONE = { x: 0, y: 0, width: 402, height: 874 };
export const LOW = { x: 21, y: 700, width: 360, height: 30 };
type Node = Omit<NativeNode, 'ref' | 'index'>;

export const node = (
  type: string,
  label: string | undefined,
  rect: NonNullable<NativeNode['rect']>,
  extra: Partial<NativeNode> = {},
): Node => ({ type, label, rect, hittable: true, depth: 2, parentIndex: 1, ...extra });

export const list = node('StaticText', 'Reminders', { x: 21, y: 151, width: 360, height: 30 });
export const save = node(
  'Button',
  'Save reminder',
  { x: 21, y: 400, width: 200, height: 44 },
  { identifier: 'save' },
);
export const toast = (extra: Partial<NativeNode> = {}): Node =>
  node('StaticText', WORDS, LOW, { identifier: TOAST_ID, ...extra });
export const keyboard = node('Keyboard', undefined, { x: 0, y: 538, width: 402, height: 336 });
export const appAlert = node('Alert', 'Allow reminders', {
  x: 60,
  y: 300,
  width: 280,
  height: 160,
});
// iOS lists the app's own alert as a node, with the page still listed behind it.
export const iosDialog = (title: string): Screen =>
  phone([
    list,
    { ...appAlert, label: title },
    node(
      'StaticText',
      title,
      { x: 70, y: 310, width: 260, height: 30 },
      { depth: 3, parentIndex: 3 },
    ),
  ]);

// Android lists only the dialog's window and marks it; only a real capture turns that mark into proof of an alert.
export function androidDialog(title: string): Promise<Screen> {
  const box = { x: 60, y: 300, width: 280, height: 160 };
  const nodes = [
    node('Application', undefined, PHONE, { depth: 0, parentIndex: undefined }),
    node('Window', undefined, box, { depth: 1, parentIndex: 0 }),
    node('android.widget.TextView', title, { ...box, height: 40 }, { identifier: 'alertTitle' }),
    node(
      'android.widget.Button',
      'OK',
      { x: 220, y: 400, width: 100, height: 44 },
      { identifier: 'button1', enabled: true },
    ),
  ].map((n, index) => ({ ...n, index, ref: `@${index}`, visibleToUser: true }));
  return captureScreen({
    appId: 'com.example.app',
    native: async () => ({
      nodes,
      appAlertWindowIndex: 1,
      appProcessIdentifier: 41,
      keyboardVisible: false,
      truncated: false,
      normalizationDroppedNodes: 0,
      surface: 'app',
      snapshotVerdict: { state: 'ok', refMapUpdated: true, nodeCount: nodes.length, reasons: [] },
    }),
    react: async () => ({}),
  });
}

const scrollArea = node('ScrollView', undefined, { x: 0, y: 100, width: 402, height: 774 });
const undoBar = node('Button', 'Undo', { x: 0, y: 680, width: 402, height: 194 });
// Taller than its scroll area: the centre is above it, the lower part still fills more than half of it.
const tall = node(
  'Other',
  undefined,
  { x: 0, y: -900, width: 402, height: 1500 },
  { identifier: TOAST_ID, depth: 3, parentIndex: 3 },
);
const field = (parent: NonNullable<NativeNode['rect']>): Node[] => [
  node('Other', undefined, parent),
  node('TextField', undefined, LOW, { identifier: TOAST_ID, depth: 3, parentIndex: 3 }),
];
const mail = node('TextField', 'Email', LOW, { value: 'ann@example.com', identifier: 'mail' });
export const MAIL_LINE = 'Email: ann@example.com';

export function phone(nodes: Node[], digest: DigestEntry[] = []): Screen {
  const all = [
    node('Application', undefined, PHONE, { depth: 0, parentIndex: undefined }),
    node('Window', undefined, PHONE, { depth: 1, parentIndex: 0 }),
    ...nodes,
  ];
  const screen = join(
    all.map((n, index) => ({ ...n, index, ref: `@${index}` })),
    digest,
  );
  screen.coverage = { native: 'complete', react: 'complete' };
  screen.appProcessIdentifier = 41;
  screen.noAlertOpen = true;
  screen.keyboardVisible = nodes.includes(keyboard);
  if (screen.keyboardVisible) screen.keyboardFrame = keyboard.rect;
  return screen;
}

const incomplete = (): Screen => ({
  ...phone([list]),
  coverage: { native: 'incomplete', react: 'unknown' },
});

export const screens = {
  open: () => phone([list, toast()]),
  gone: () => phone([list]),
  longerText: () => phone([list, node('StaticText', `${WORDS} today`, LOW)]),
  slidOff: () => phone([list, toast({ rect: { ...LOW, y: 1200 } })]),
  onlyInReact: () => phone([list], [{ testID: TOAST_ID, text: WORDS, role: 'text' }]),
  underKeyboard: () => phone([list, toast(), keyboard]),
  underView: () => phone([list, scrollArea, { ...toast(), depth: 3, parentIndex: 3 }, undoBar]),
  behindAlert: () => phone([list, toast(), appAlert]),
  unresolved: (): Screen => ({ ...phone([list]), unresolvedText: [WORDS] }),
  incomplete,
  hiddenInPlace: () => phone([list, toast({ visibleToUser: false, hittable: false })]),
  tallOpen: () => phone([list, scrollArea, tall]),
  tallBehindAlert: () => phone([list, scrollArea, tall, appAlert]),
  fieldOpen: () => phone([list, ...field(PHONE)]),
  // The frame is on screen inside a parent that is wholly off it, so the place is unknown.
  fieldPlaceUnknown: () => phone([list, ...field({ ...PHONE, y: 900 })]),
  mailOpen: () => phone([list, mail]),
  mailUnderKeyboard: () => phone([list, mail, keyboard]),
  devError: (): Screen => ({ ...phone([list]), devError: { message: 'Render error' } }) as Screen,
};

export interface Story {
  before?: () => Screen;
  // The screen `age` ms after the send; `settle` when a settle read asks, not the walk's own capture, and `picture`
  // when that capture also takes one.
  after: (age: number, settle: boolean, picture: boolean) => Screen;
  // A reading handed over before the send is authorized.
  presend?: () => Screen;
  plan?: string;
  exact?: 'text' | 'id';
  android?: boolean;
  setup?: (deps: WalkerDeps) => void;
  act?: ActResult;
}

const READ_MS = 720;
const SETTLE_READ_MS = 650;
const RETURN_MS = 170;
export const PLAN = `1. Tap "save"\n2. Wait for "${WORDS}" to appear`;

export async function walkAfterTap(story: Story, store?: BlockStore) {
  const f = walker(
    [],
    scriptedJudge(() => {
      throw new Error('a quoted plan asks no model');
    }),
  );
  let now = 0;
  let sentAt: number | undefined;
  let sends = 0;
  const captures: number[] = [];
  const at = (settle: boolean, picture = false): Screen =>
    sentAt === undefined
      ? (story.before ?? (() => phone([save])))()
      : story.after(now - sentAt, settle, picture);
  const { deps } = f;
  deps.platform = story.android ? 'android' : 'ios';
  deps.now = () => now;
  deps.sleep = async (ms) => {
    now += ms;
  };
  deps.captureScreen = async (read) => {
    now += READ_MS / 2;
    const seen = at(false, read?.textPaint === true);
    now += READ_MS / 2;
    captures.push(sentAt === undefined ? -1 : now - sentAt);
    return seen;
  };
  deps.settleScreen = async (read) => read as unknown as Screen;
  deps.press = async (_ref, context: QaDispatchContext) => {
    if (story.presend) await context.onSettleRead(story.presend());
    context.authorize();
    sends += 1;
    sentAt = now;
    now += RETURN_MS;
    let last: string | undefined;
    for (let i = 0; i < 10; i++) {
      now += SETTLE_READ_MS / 2;
      const seen = at(true);
      now += SETTLE_READ_MS / 2;
      await context.onSettleRead(seen);
      const signature = screenSignature(seen);
      if (signature === last) break;
      last = signature;
      now += 200;
    }
    return story.act ?? { ok: true, proven: false };
  };
  story.setup?.(deps);
  const parsed = parsePlan(story.plan ?? PLAN);
  if (!parsed.blocks) throw new Error(JSON.stringify(parsed.refused));
  if (story.exact)
    for (const item of parsed.blocks.flatMap((b) => b.items))
      if (item.kind === 'wait') item.target.exact = story.exact;
  const ledger = await runPlan(parsed.blocks, deps, [], store);
  const row = (line: number): LedgerRow | undefined =>
    ledger.steps.filter((s) => s.line === line).at(-1);
  return { ledger, row, rows: f.rows, captures, sends: () => sends };
}
