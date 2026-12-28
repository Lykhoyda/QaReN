import '../../helpers/private-tmp.ts';
// Intent for this file: the approved behavior of `qaren check --pace <seconds>`. A run a person watches leaves each
// screen up for at least that long before the next Tap, Double tap, Scroll, Swipe, Back, Open link or dialog step;
// checks and Fills run at once, nothing waits before the first action or after the last line, and a walk without it is unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Ledger } from '../../../dist/qa/ledger.js';
import { parsePlan, type Block } from '../../../dist/qa/plan.js';
import type { Judge } from '../../../dist/qa/questions.js';
import { RequestFaultUnavailable } from '../../../dist/qa/request-faults.js';
import type { Element, Screen } from '../../../dist/qa/screen.js';
import { runPlan, type BlockStore, type WalkerDeps } from '../../../dist/qa/walker.js';
import { choice, element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';

const PACE = 4_000;
const READ_MS = 100;

function blocks(markdown: string): Block[] {
  const parsed = parsePlan(markdown);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  return parsed.blocks;
}

interface Device {
  deps: WalkerDeps;
  actions: string[];
  // When each action went out, by its name and in order.
  sent: { what: string; at: number }[];
  // Each sleep: when it began and how long it was.
  sleeps: { at: number; ms: number }[];
  // When each passed row was written, by plan line.
  passed: Map<number, number>;
  at(what: string): number;
}

// The shared stub walker on a clock that only reads and sleeps move: a read costs 100 ms, and the screen is a function
// of the clock and of what was sent. timing is supplied as the real session does, so rows carry their durations.
function device(
  render: (now: number, sent: Device['sent']) => Element[],
  extra: Partial<WalkerDeps> = {},
  judge: Judge = scriptedJudge(() => assert.fail('a literal plan must never ask Jev')),
): Device {
  const base = walker([], judge, { ok: true, proven: false });
  let now = 0;
  const sent: Device['sent'] = [];
  const sleeps: Device['sleeps'] = [];
  const passed = new Map<number, number>();
  const sending =
    <A extends unknown[]>(name: (...args: A) => string, proven = false) =>
    async (...args: A) => {
      const context = args.find(
        (arg): arg is A[number] & { authorize(): void } =>
          typeof (arg as { authorize?: unknown } | undefined)?.authorize === 'function',
      );
      assert.ok(context, 'an action went out without its dispatch context');
      context.authorize();
      sent.push({ what: name(...args), at: now });
      base.actions.push(name(...args));
      return { ok: true, proven };
    };
  const deps: WalkerDeps = {
    ...base.deps,
    captureScreen: async (): Promise<Screen> => {
      now += READ_MS;
      return screen(render(now, sent));
    },
    press: sending((ref: string) => `press ${ref}`, true),
    fill: sending((ref: string) => `fill ${ref}`, true),
    scroll: sending((direction: string) => `scroll ${direction}`),
    back: sending(() => 'back'),
    dialog: sending((action: string) => `dialog ${action}`, true),
    hideDevMenu: async () => ({ ok: true, proven: true }),
    timing: () => {},
    now: () => now,
    sleep: async (ms) => {
      sleeps.push({ at: now, ms });
      now += ms;
    },
    row: (row) => {
      if (row.outcome === 'pass') passed.set(row.line, now);
    },
    ...extra,
  } as WalkerDeps;
  return {
    deps,
    actions: base.actions,
    sent,
    sleeps,
    passed,
    at: (what) => {
      const found = sent.find((action) => action.what === what);
      assert.ok(found, `${what} was never sent: ${base.actions.join(', ')}`);
      return found.at;
    },
  };
}

const walk = async (plan: string, on: Device, store?: BlockStore): Promise<Ledger> =>
  (await runPlan(blocks(plan), on.deps, [], store)) as Ledger;

// The wait before a line's step, summed over its rows: it sits on the first row written after it.
const pacedOn = (ledger: Ledger, line: number): number | undefined => {
  const waits = ledger.steps
    .filter((row) => row.line === line)
    .flatMap((row) => (row.timing?.paceMs === undefined ? [] : [row.timing.paceMs]));
  return waits.length ? waits.reduce((sum, ms) => sum + ms, 0) : undefined;
};

const title = element('@title', 'Tasks', { kind: 'text', testID: 'title' });
const open = element('@open', 'Open', { testID: 'open' });
const next = element('@next', 'Next', { testID: 'next' });
const email = element('@email', 'Email', { kind: 'input', testID: 'email' });
const name = element('@name', 'Name', { kind: 'input', testID: 'name' });
const city = element('@city', 'City', { kind: 'input', testID: 'city' });
const everything = () => [title, open, next, email, name, city];

const TWO_TAPS = '1. Tap "Open"\n✓ "Tasks"\n✓ "Next"\n2. Tap "Next"\n';

test('a Tap waits out the pace after the last passed Tap, and the checks between them do not', async () => {
  const paced = device(everything, { paceMs: PACE });
  const ledger = await walk(TWO_TAPS, paced);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(paced.actions, ['press @open', 'press @next']);
  const opened = paced.passed.get(1)!;
  assert.ok(paced.at('press @next') - opened >= PACE, 'the second Tap went out early');
  assert.ok(paced.passed.get(3)! - opened < 1_000, 'the checks waited');
  assert.equal(paced.sleeps.length, 1);
  assert.equal(paced.sleeps[0].at, paced.passed.get(3));
  assert.equal(pacedOn(ledger, 4), paced.sleeps[0].ms);
  for (const line of [1, 2, 3]) assert.equal(pacedOn(ledger, line), undefined, `line ${line}`);
});

test('without the option the same walk never sleeps and its rows name no wait', async () => {
  const plain = device(everything);
  const ledger = await walk(TWO_TAPS, plain);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(plain.sleeps, []);
  assert.ok(ledger.steps.every((row) => !('paceMs' in row.timing!)));
});

// A Swipe is parsed as a Scroll, so it has no row of its own.
test('Double tap, Scroll, Back and a dialog step each wait like a Tap', async () => {
  const ask = element('@ask', 'Allow notifications?', { kind: 'text' });
  for (const [line, what, front] of [
    ['Double tap "Next"', 'press @next', 'app'],
    ['Scroll down', 'scroll down', 'app'],
    ['Go back', 'back', 'app'],
    ['Accept the dialog', 'dialog accept', 'dialog'],
  ] as const) {
    const on = device(everything, { paceMs: PACE });
    const read = on.deps.captureScreen;
    on.deps.captureScreen = async (options) => {
      const seen = await read(options);
      return front === 'dialog' && on.sent.length === 1
        ? { ...seen, front, elements: [ask], visibleText: ['Allow notifications?'] }
        : seen;
    };
    await walk(`1. Tap "Open"\n2. ${line}\n`, on);
    assert.ok(on.at(what) - on.passed.get(1)! >= PACE, `${line} went out early`);
  }
});

// Intent: Open link is paced like a Tap. The stand-in only records when the link went out.
const withLink = (extra: Partial<WalkerDeps>): Device => {
  const on: Device = device(everything, {
    ...extra,
    linkSession: {
      open: async () => {
        on.sent.push({ what: 'link', at: on.deps.now() });
        return 'none';
      },
      cancelPrompt: async () => assert.fail('no question was open'),
    },
  });
  return on;
};
const LINK = 'Open link "myapp://orders"';

test('Open link waits out the pace after the last passed Tap', async () => {
  const on = withLink({ paceMs: PACE });
  const ledger = await walk(`1. Tap "Open"\n2. ${LINK}\n`, on);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger));
  assert.ok(on.at('link') - on.passed.get(1)! >= PACE, 'the link went out early');
  assert.equal(pacedOn(ledger, 2), on.sleeps[0].ms);
});

test('a Tap after Open link waits out the pace from the link line', async () => {
  const on = withLink({ paceMs: PACE });
  const ledger = await walk(`1. ${LINK}\n2. Tap "Next"\n`, on);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger));
  assert.ok(on.at('press @next') - on.passed.get(1)! >= PACE, 'the Tap went out early');
});

test('without the option a plan with Open link never sleeps', async () => {
  const on = withLink({});
  const ledger = await walk(`1. Tap "Open"\n2. ${LINK}\n3. Tap "Next"\n`, on);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger));
  assert.deepEqual(on.sleeps, []);
});

test('the time counts from a Wait that passed after the Tap', async () => {
  const on = device(
    (now, sent) => (sent.length && now >= sent[0].at + 3_000 ? [title, next] : [open]),
    { paceMs: PACE },
  );
  const ledger = await walk('1. Tap "Open"\n2. Wait for "Tasks" to appear\n3. Tap "Next"\n', on);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.ok(
    on.passed.get(2)! - on.passed.get(1)! >= 2_500,
    'the Wait must pass well after the Tap',
  );
  assert.ok(on.at('press @next') - on.passed.get(2)! >= PACE);
});

test('nothing waits before the first action, even after a Wait, and nothing after the last line', async () => {
  const on = device(everything, { paceMs: PACE });
  const ledger = await walk('1. Wait for "Tasks" to appear\n2. Tap "Open"\n✓ "Tasks"\n', on);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(on.sleeps, []);
});

test('Fills go at once and the Tap after them waits from the last one', async () => {
  const on = device(everything, { paceMs: PACE });
  const ledger = await walk(
    '1. Tap "Open"\n2. Fill "Email" with "a@example.com"\n3. Fill "Name" with "Ada"\n4. Fill "City" with "Rome"\n5. Tap "Next"\n',
    on,
  );
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  for (const line of [2, 3, 4]) assert.equal(pacedOn(ledger, line), undefined, `Fill ${line}`);
  assert.ok(on.passed.get(4)! - on.passed.get(1)! < PACE, 'a Fill waited');
  assert.ok(on.at('press @next') - on.passed.get(4)! >= PACE);
});

// The walker refuses every keyboard Enter today; the wait must not delay that answer.
test('a keyboard Enter does not wait', async () => {
  const on = device(everything, { paceMs: PACE });
  const ledger = await walk('1. Tap "Open"\n2. Keyboard Enter\n', on);
  assert.equal(ledger.verdict, 'REFUSED');
  assert.deepEqual(on.sleeps, []);
});

test('the time carries over from one block to the next', async () => {
  const on = device(everything, { paceMs: PACE });
  const ledger = await walk('### One\n1. Tap "Open"\n\n### Two\n1. Tap "Next"\n', on);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.ok(on.at('press @next') - on.at('press @open') >= PACE);
});

test('a described Tap decides on the screen after the wait, not on the one a check read before it', async () => {
  const before = element('@old', 'Next', { testID: 'next' });
  const after = element('@new', 'Next', { testID: 'next' });
  const run = async (paceMs?: number) => {
    const judge = scriptedJudge(
      (questions) =>
        Object.fromEntries(
          Object.entries(questions).map(([id, question]) => {
            if (question.type !== 'choice') return [id, { type: 'noul', noul: 0.99 }];
            const wanted = Object.keys(question.criteria!).find((key) =>
              question.criteria![key].includes('Next'),
            );
            return [id, choice(question, wanted ?? 'e0')];
          }),
        ) as never,
    );
    const on = device(
      (now, sent) => [title, ...(sent.length ? [now < 3_000 ? before : after] : [open])],
      paceMs === undefined ? {} : { paceMs },
      judge,
    );
    const ledger = await walk(
      '1. Tap "Open"\n✓ the tasks screen is shown\n2. Tap the next button\n',
      on,
    );
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    return { on, asked: judge.requests.length };
  };
  const plain = await run();
  const paced = await run(PACE);
  assert.equal(plain.on.actions.at(-1), 'press @old');
  assert.equal(paced.on.actions.at(-1), 'press @new');
  assert.equal(paced.asked, plain.asked + 1, 'the wait costs one more decision');
});

test('the wait leaves the step its own 15 s to find its target', async () => {
  const on = device(
    (now, sent) => (sent.length ? (now >= sent[0].at + PACE + 14_000 ? [next] : [title]) : [open]),
    { paceMs: PACE },
  );
  const ledger = await walk('1. Tap "Open"\n2. Tap "Next"\n', on);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
});

// The documented limit: the time counts from the passed Tap, not from the moment its screen is drawn.
test('a Tap whose target appears after the pace goes out as soon as the target is there', async () => {
  const on = device(
    (now, sent) => (sent.length ? (now >= sent[0].at + 6_000 ? [next] : [title]) : [open]),
    { paceMs: PACE },
  );
  const ledger = await walk('1. Tap "Open"\n2. Tap "Next"\n', on);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  const shown = on.at('press @open') + 6_000;
  assert.ok(on.at('press @next') - shown < PACE, 'the Tap waited again for the late screen');
});

test('a request fault that stops during the wait ends the walk before the waiting Tap', async () => {
  let lost = false;
  const on = device(everything, {
    paceMs: PACE,
    requestFaults: {
      async arm() {},
      check() {
        if (lost) throw new RequestFaultUnavailable('the app stopped answering');
      },
    },
  });
  const sleep = on.deps.sleep;
  on.deps.sleep = async (ms) => {
    await sleep(ms);
    lost = true;
  };
  const ledger = await walk(
    '1. Fail the next request to "/save" with status 503\n2. Tap "Open"\n3. Tap "Next"\n',
    on,
  );
  assert.equal(ledger.verdict, 'REFUSED');
  assert.deepEqual(on.actions, ['press @open']);
});

test('a cancel during the wait sends nothing afterwards', async () => {
  let cancelled = false;
  const on = device(everything, { paceMs: PACE, cancelled: () => cancelled });
  const sleep = on.deps.sleep;
  on.deps.sleep = async (ms) => {
    await sleep(ms);
    cancelled = true;
  };
  const ended = await walk('1. Tap "Open"\n2. Tap "Next"\n', on).then(
    (ledger) => JSON.stringify(ledger),
    (error: Error) => String(error),
  );
  assert.match(ended, /RUN_CANCELLED/);
  assert.deepEqual(on.actions, ['press @open']);
});

test('a Tap that fails after its wait still says how long the wait was', async () => {
  const on = device((_now, sent) => (sent.length ? [title] : [open]), { paceMs: PACE });
  const ledger = await walk('1. Tap "Open"\n2. Tap "Next"\n', on);
  assert.equal(ledger.verdict, 'FAIL');
  assert.deepEqual(on.actions, ['press @open']);
  assert.equal(pacedOn(ledger, 2), on.sleeps[0].ms);
});

test('a login the plan runs into is typed at once', async () => {
  const wall = element('@signin', 'Sign in', { testID: 'login-screen' });
  const submit = element('@submit', 'Submit', { testID: 'submit' });
  const on = device(
    (_now, sent) => {
      const did = (what: string) => sent.some((action) => action.what === what);
      if (did('press @submit')) return [title, next];
      return did('press @open') ? [wall, submit] : [open];
    },
    {
      paceMs: PACE,
      login: {
        marker: { id: 'login-screen' },
        block: {
          ...blocks('## QA\n\n### Login\n\n1. Tap "Sign in"\n2. Tap "Submit"\n')[0],
          slug: 'login',
        },
      },
    },
  );
  // A check or a Fill meets the login screen at once, while the time since the Tap is still short.
  const ledger = await walk('1. Tap "Open"\n✓ "Tasks"\n2. Tap "Next"\n', on);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.ok(on.at('press @signin') - on.passed.get(1)! < 1_000, 'the login itself waited');
  assert.ok(
    on.at('press @submit') - on.at('press @signin') < 1_000,
    'a step of the login replay waited',
  );
  assert.ok(on.at('press @next') - on.at('press @open') >= PACE, 'the Tap after the login did not');
});

test('a replayed block waits the same way, and a line it misses waits only once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qaren-pace-'));
  mkdirSync(join(dir, '.qaren'));
  const store: BlockStore = { appRoot: dir, platform: 'ios', appId: 'com.example.app' };
  const plan = '### Save\n1. Tap "Open"\n2. Tap "Next"\n';
  try {
    const saved = await walk(plan, device(everything), store);
    assert.equal(saved.verdict, 'PASS', JSON.stringify(saved.failure));

    const replayed = device(everything, { paceMs: PACE });
    const ledger = await walk(plan, replayed, store);
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.equal(ledger.blocks[0].source, 'replayed');
    assert.ok(replayed.at('press @next') - replayed.at('press @open') >= PACE);

    // The target lands after the replay gave up on it, so the plan's own words are walked from that line.
    const missed = device(
      (now, sent) => (sent.length ? (now >= sent[0].at + 10_000 ? [next] : [title]) : [open]),
      { paceMs: PACE },
    );
    const patched = await walk(plan, missed, store);
    assert.equal(patched.verdict, 'PASS', JSON.stringify(patched.failure));
    assert.match(patched.path ?? '', /^replay→walk@/);
    const line = patched.steps.at(-1)!.line;
    assert.equal(
      patched.steps.filter((row) => row.line === line && row.timing?.paceMs !== undefined).length,
      1,
    );
    assert.ok(pacedOn(patched, line)! <= PACE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
