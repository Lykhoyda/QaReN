// The asked rule: the advice about a quoted Wait that saw its words inside a longer text belongs to one ending,
// a plain quoted Wait line of the plan, on its first try, that timed out on the line's own words. Every other
// ending keeps its message. A Wait with its own limit, or words seen only while the Tap settled, is not told to
// use a check line. Every ending below has the longer text on screen before it ends.
import '../../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CaptureDeadline } from '../../../dist/qa/capture.js';
import type { Ledger, LedgerRow } from '../../../dist/qa/ledger.js';
import { ResolutionError } from '../../../dist/qa/resolve.js';
import { join as joinScreen, type Screen } from '../../../dist/qa/screen.js';
import { loginBlock, type BlockStore, type WalkerDeps } from '../../../dist/qa/walker.js';
import {
  iosDialog,
  keyboard,
  list,
  LOW,
  node,
  phone,
  save,
  toast,
  walkAfterTap,
  type Story,
} from './early-wait-fixtures.ts';

const PART = 'Reminder set for';
const LONGER = `${PART} 9:00`;
const TAP = '1. Tap "save"';
const WAIT = `Wait for "${PART}" to appear`;
const PLAN = `${TAP}\n2. ${WAIT}`;

const words = (label: string, extra = {}) => node('StaticText', label, LOW, extra);
const partial = (): Screen => phone([list, words(LONGER)]);
const whole = (): Screen => phone([list, words(PART)]);
const gone = (): Screen => phone([list]);
const button = (label: string, identifier: string) =>
  node('Button', label, save.rect!, { identifier });
const wall = (): Screen => phone([button('Sign in', 'login-screen'), words(LONGER)]);
const signIn = (): Screen => phone([button('Sign in', 'login-screen')]);
const popup = (): Screen => {
  const close = { ...button('Close', 'close'), ref: '@close' };
  return joinScreen(
    [close],
    [],
    'app',
    { native: 'complete', react: 'complete' },
    { hosts: [], complete: true },
    { source: 'xcui-live', nodes: [{ status: 'observed', labelSource: 'direct' }] },
  );
};
const then =
  (later: () => Screen, from = 5_000) =>
  (age: number): Screen =>
    age < from ? partial() : later();

type Advice = 'quote or check' | 'quote' | 'none';
interface Seen {
  ledger?: Ledger;
  rows: LedgerRow[];
  names: string[];
  captures: number[];
}
interface Ending {
  name: string;
  advice: Advice;
  // What the receipt says when the run got to this ending, so a case cannot pass by ending elsewhere.
  reached: RegExp;
  run(): Promise<Seen>;
}

async function walk(story: Story, store?: BlockStore): Promise<Seen> {
  const names: string[] = [];
  const rows: LedgerRow[] = [];
  const captures: number[] = [];
  let ledger: Ledger | undefined;
  try {
    const result = await walkAfterTap(
      {
        plan: PLAN,
        android: true,
        ...story,
        setup: (deps) => {
          // Without it the walker recovers from nothing, and no case with a retry would get one.
          deps.hideDevMenu = async () => ({ ok: true, proven: true });
          const { row } = deps;
          deps.row = (written) => {
            rows.push(written);
            row(written);
          };
          deps.screenshot = async (name) => {
            names.push(name);
            return name;
          };
          story.setup?.(deps);
          const capture = deps.captureScreen;
          deps.captureScreen = (options) => {
            captures.push(deps.now());
            return capture(options);
          };
        },
      },
      store,
    );
    ledger = result.ledger;
  } catch (error) {
    // A cancelled run writes no ledger.
    if ((error as { code?: string }).code !== 'RUN_CANCELLED') throw error;
  }
  return { ledger, rows, names, captures };
}

const login =
  (setup: (deps: WalkerDeps) => void, block: Parameters<typeof loginBlock>[1]['steps']) =>
  (deps: WalkerDeps) => {
    deps.login = {
      marker: { id: 'login-screen' },
      block: loginBlock('login', {
        header: { appId: 'com.example.app', plan: 'login', planHash: 'h', platform: 'android' },
        steps: block,
      }),
    };
    setup(deps);
  };
const waitStep = { raw: `1. ${WAIT}`, kind: 'wait' as const, selector: { text: PART } };

// A saved block from a passing walk, then the ending under test replayed against another screen.
async function replayed(seed: () => Screen, later: Story): Promise<Seen> {
  const appRoot = mkdtempSync(join(tmpdir(), 'partial-wait-'));
  mkdirSync(join(appRoot, '.qaren'));
  const store = { appRoot, platform: 'android', appId: 'com.example.app' } as const;
  const first = await walk({ after: seed }, store);
  assert.equal(first.ledger!.verdict, 'PASS', JSON.stringify(first.ledger!.failure));
  return walk(later, store);
}

// The read that reports a failure is taken after the Wait's last judged one: only that read shows `screen`.
async function onReportingRead(screen: () => Screen, story: Story = {}): Promise<Seen> {
  const at = (last: number) => {
    let reads = 0;
    return walk({
      ...story,
      after: partial,
      setup: (deps) => {
        const capture = deps.captureScreen;
        deps.captureScreen = async (options) => {
          const read = await capture(options);
          return ++reads === last ? screen() : read;
        };
      },
    });
  };
  return at((await at(0)).captures.length);
}

const ENDINGS: Ending[] = [
  {
    name: 'time out on an unchanged screen',
    advice: 'quote or check',
    reached: /did not change across/,
    run: () => walk({ after: partial }),
  },
  {
    name: 'time out on a changing screen',
    advice: 'quote or check',
    reached: /ITEM_DEADLINE_EXCEEDED/,
    run: () => {
      let reads = 0;
      return walk({ after: () => phone([list, words(LONGER), words(`${++reads}`)]) });
    },
  },
  {
    name: "a replayed block times out on the line's words",
    advice: 'quote or check',
    reached: /"source":"replayed"/,
    run: () =>
      replayed(() => phone([list, toast({ label: PART })]), {
        after: () => phone([list, words(LONGER, { identifier: 'reminder-banner' })]),
      }),
  },
  {
    name: 'a replay miss, then the re-walk times out',
    advice: 'quote or check',
    reached: /replay→walk/,
    run: () => replayed(whole, { after: partial }),
  },
  {
    name: 'a Wait with its own limit',
    advice: 'quote',
    reached: /within 8s/,
    run: () => walk({ plan: `${PLAN} within 8 s`, after: partial }),
  },
  {
    name: 'words seen only while the Tap settled',
    advice: 'quote',
    reached: /target visibility: absent/,
    run: () => walk({ after: then(gone, 1_700) }),
  },
  {
    // The cases below change the screen the same way and add one thing each.
    name: 'the longer text leaves and nothing else happens',
    advice: 'quote or check',
    reached: /target visibility: absent/,
    run: () => walk({ after: then(gone) }),
  },
  {
    name: 'a saved login Wait stored as text',
    advice: 'none',
    reached: /"block":"login"/,
    run: () => walk({ before: wall, after: gone, setup: login(() => {}, [waitStep]) }),
  },
  {
    name: 'a saved login Wait on its own words',
    advice: 'none',
    reached: /"block":"login"/,
    run: () =>
      walk({
        before: wall,
        after: gone,
        setup: login(() => {}, [{ ...waitStep, selector: { id: 'note' } }]),
      }),
  },
  {
    name: 'a second try after a system prompt',
    advice: 'none',
    reached: /"outcome":"retry"/,
    run: () => {
      let open = true;
      return walk({
        after: () => (open ? { ...popup(), front: 'dialog' } : partial()),
        setup: (deps) => {
          deps.dialog = async () => {
            open = false;
            return { ok: true, proven: true, executed: true };
          };
        },
      });
    },
  },
  {
    name: 'a second try after a pop-up',
    advice: 'none',
    reached: /"outcome":"retry"/,
    run: () => {
      let open = true;
      return walk({
        android: false,
        plan: `1. ${WAIT}`,
        before: () => (open ? popup() : partial()),
        after: gone,
        setup: (deps) => {
          deps.press = async (_ref, context) => {
            context.authorize();
            open = false;
            return { ok: true, proven: false, executed: true };
          };
        },
      });
    },
  },
  {
    name: 'a second try after a late login',
    advice: 'none',
    reached: /"origin":"support"/,
    run: () => {
      let signedIn = false;
      return walk({
        plan: `1. ${WAIT}`,
        before: () => (signedIn ? partial() : signIn()),
        after: gone,
        setup: login(
          (deps) => {
            deps.press = async (_ref, context) => {
              context.authorize();
              signedIn = true;
              return { ok: true, proven: false, executed: true };
            };
          },
          [{ raw: '1. Tap "Sign in"', kind: 'press', selector: { id: 'login-screen' } }],
        ),
      });
    },
  },
  {
    name: 'a second try after a runner restart',
    advice: 'none',
    reached: /"outcome":"retry"/,
    run: () => {
      let reads = 0;
      return walk({
        plan: `1. ${WAIT}`,
        before: partial,
        after: gone,
        setup: (deps) => {
          const capture = deps.captureScreen;
          deps.captureScreen = (options) => {
            if (++reads === 1) throw new CaptureDeadline();
            return capture(options);
          };
          deps.recoverRunner = async () => 'relaunched';
        },
      });
    },
  },
  {
    // Its own line 1, the number of the plan's Wait that saw the longer text.
    name: 'a saved login the Wait starts, whose own Wait times out',
    advice: 'none',
    reached: /"block":"login"/,
    run: () => {
      let now = () => 0;
      return walk({
        plan: `1. ${WAIT}`,
        before: () => (now() < 10_000 ? partial() : signIn()),
        after: gone,
        setup: login(
          (deps) => {
            now = deps.now;
          },
          // Stored with another selector, so the login waits for its own words instead of refusing at once.
          [{ ...waitStep, selector: { id: 'note' } }],
        ),
      });
    },
  },
  {
    name: "a block's starts on: line",
    advice: 'none',
    reached: /BLOCK_START_MISSING/,
    run: () =>
      walk({
        plan: `## QA\n\n### Reminders\n\nstarts on: ${PART}\n\n1. Tap "save"`,
        before: partial,
        after: gone,
      }),
  },
  {
    name: "a saved login's rebuilt starts on: line",
    advice: 'none',
    reached: /"block":"login"/,
    run: () =>
      walk({
        before: wall,
        after: gone,
        setup: login(() => {}, [{ ...waitStep, raw: `starts on: ${PART}` }]),
      }),
  },
  {
    name: 'a person step',
    advice: 'none',
    reached: /within 10s/,
    run: () =>
      walk({
        plan: `1. Ask the person to "set a reminder" and wait for "${PART}" within 10 s`,
        before: partial,
        after: gone,
      }),
  },
  {
    name: 'a later step owns the decline',
    advice: 'none',
    reached: /line 2 targets this control/,
    run: () => {
      let now = () => 0;
      return walk({
        android: false,
        plan: `1. ${WAIT}\n2. Tap "Close"`,
        before: () => (now() < 1_500 ? partial() : popup()),
        after: gone,
        setup: (deps) => {
          now = deps.now;
        },
      });
    },
  },
  {
    name: 'a render error',
    advice: 'none',
    reached: /development error overlay/,
    run: () =>
      walk({ after: then(() => ({ ...gone(), devError: { message: 'Render error' } }) as Screen) }),
  },
  {
    name: 'an app alert',
    advice: 'none',
    reached: /alert/i,
    run: () => walk({ android: false, after: then(() => iosDialog('Allow notifications')) }),
  },
  {
    // On Android an alert without its window marker does not rewrite the failure, so the condition must refuse it.
    name: 'an app alert Android lists without its window marker',
    advice: 'none',
    reached: /alert is in front/,
    run: () =>
      walk({
        plan: `${PLAN} within 2 s`,
        after: then(() => iosDialog('Allow notifications'), 2_500),
      }),
  },
  {
    name: 'a system dialog',
    advice: 'none',
    reached: /dialog/i,
    run: () =>
      walk({
        android: false,
        after: then(() => ({ ...iosDialog('Allow notifications'), front: 'dialog' })),
      }),
  },
  {
    name: 'a changed app process',
    advice: 'none',
    reached: /APP_PROCESS/,
    run: () =>
      walk({
        after: then(() => ({ ...partial(), appProcessIdentifier: 42 })),
        setup: (deps) => {
          deps.appProcess = { expected: 41, read: async () => 42 };
        },
      }),
  },
  {
    name: 'the words whole under the keyboard',
    advice: 'none',
    reached: /present-but-unavailable/,
    run: () => walk({ after: then(() => phone([list, words(PART), keyboard])) }),
  },
  {
    name: 'a system dialog that stays',
    advice: 'none',
    reached: /dialog/i,
    run: () =>
      walk({
        android: false,
        after: then(() => ({ ...iosDialog('Allow notifications'), front: 'dialog' }), 1_700),
      }),
  },
  {
    name: 'two elements with those words as testID',
    advice: 'none',
    reached: /duplicate|2 /i,
    run: () =>
      walk({
        after: then(() =>
          phone([words('One', { identifier: PART }), words('Two', { identifier: PART })]),
        ),
      }),
  },
  {
    name: 'a listed testID of those words, off screen',
    advice: 'none',
    reached: /target visibility: absent/,
    run: () =>
      walk({
        after: then(() =>
          phone([node('StaticText', 'Later', { ...LOW, y: 1200 }, { identifier: PART })]),
        ),
      }),
  },
  {
    name: 'the words whole on the reporting read',
    advice: 'none',
    reached: /Reminders \| Reminder set for</,
    run: () => onReportingRead(whole),
  },
  {
    name: 'a testID of those words listed only on the reporting read',
    advice: 'none',
    reached: /ITEM_DEADLINE_EXCEEDED|did not appear/,
    run: () => onReportingRead(() => phone([list], [{ role: 'text', testID: PART }])),
  },
  {
    name: 'an app alert only on the reporting read',
    advice: 'none',
    reached: /Allow notifications|alert/i,
    run: () => onReportingRead(() => iosDialog('Allow notifications'), { android: false }),
  },
  {
    name: 'a system dialog only on the reporting read',
    advice: 'none',
    reached: /dialog/i,
    run: () =>
      onReportingRead(() => ({ ...iosDialog('Allow notifications'), front: 'dialog' }), {
        android: false,
      }),
  },
  {
    // Recovery leaves a dialog the next line answers, so the failure reports it.
    name: 'a system dialog the next step answers, only on the reporting read',
    advice: 'none',
    reached: /"front":"dialog"/,
    run: () =>
      onReportingRead(() => ({ ...iosDialog('Allow notifications'), front: 'dialog' }), {
        android: false,
        plan: `${PLAN}\n3. Dismiss the dialog`,
      }),
  },
  {
    name: 'no read of the Wait finishes in time',
    advice: 'none',
    reached: /"line":2,.*no capture completed|"line":2,.*ITEM_DEADLINE/,
    run: () => {
      let settled = false;
      return walk({
        after: partial,
        setup: (deps) => {
          const { row } = deps;
          deps.row = (written) => {
            if (written.line === 1) settled = true;
            row(written);
          };
          const capture = deps.captureScreen;
          deps.captureScreen = (options) => {
            if (settled) throw new CaptureDeadline();
            return capture(options);
          };
        },
      });
    },
  },
  {
    name: 'words only React lists',
    advice: 'none',
    reached: /react/i,
    run: () => walk({ after: then(() => phone([list], [{ role: 'text', testID: PART }])) }),
  },
  {
    name: 'an unsure reading',
    advice: 'none',
    reached: /UNSURE/,
    run: () => walk({ after: then(() => ({ ...gone(), unresolvedText: [PART] })) }),
  },
  {
    name: 'a cancelled run',
    advice: 'none',
    reached: /RUN_CANCELLED/,
    run: () => {
      let now = () => 0;
      return walk({
        after: partial,
        setup: (deps) => {
          now = deps.now;
          deps.cancelled = () => now() > 8_000;
        },
      });
    },
  },
  {
    name: 'an ending nobody listed: the reader breaks',
    advice: 'none',
    reached: /the reader broke/,
    run: () =>
      walk({
        after: then(() => {
          throw new ResolutionError({
            refuse: 'SCREEN_EVIDENCE_INCOMPLETE',
            reason: 'the reader broke',
          });
        }),
      }),
  },
];

const SAID = /a read showed the quoted words only inside a longer text/;
const ADVICE = /a quoted Wait passes only on a whole text/;
const SUGGESTION = {
  'quote or check':
    /quote the whole text, or, when part of it varies, use a check line \(✓\) with the same words, which passes on part of a text$/,
  quote: /quotes part of one: quote the whole text$/,
};

test('the partial-text advice shows at its one ending, and no other', async (t) => {
  for (const ending of ENDINGS)
    await t.test(ending.name, async () => {
      const { ledger, rows } = await ending.run();
      const receipt = JSON.stringify([ledger ?? null, rows]);
      assert.match(receipt, ending.reached);
      // The streamed rows are value-free: they name the failed row and never carry any of the wording.
      if (ledger?.verdict === 'FAIL') assert.ok(rows.some((row) => row.outcome === 'fail'));
      assert.doesNotMatch(JSON.stringify(rows), SAID);
      assert.doesNotMatch(JSON.stringify(rows), ADVICE);
      if (ending.advice === 'none') {
        assert.doesNotMatch(JSON.stringify(ledger) ?? '', SAID);
        assert.doesNotMatch(JSON.stringify(ledger) ?? '', ADVICE);
        return;
      }
      assert.match(ledger!.failure!.seen, SAID);
      assert.match(ledger!.failure!.suggestion!, SUGGESTION[ending.advice]);
      assert.equal(rows.filter((row) => row.outcome === 'fail').length, 1);
    });
});
