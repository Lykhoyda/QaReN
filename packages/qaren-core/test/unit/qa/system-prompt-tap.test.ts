// AI-643: a Tap on a button of an iOS system prompt passes only on the runner's proof that it tapped exactly
// that button and that the prompt closed. It is never sent as an ordinary press.
import '../../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePlan, type Block } from '../../../dist/qa/plan.js';
import { NativeCaptureError } from '../../../dist/qa/capture.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { join as joinScreen, type DigestEntry, type Screen } from '../../../dist/qa/screen.js';
import { renderReason } from '../../../dist/qa/untrusted.js';
import {
  runPlan,
  walkBlock,
  type ActResult,
  type BlockStore,
  type WalkOutcome,
  type WalkerDeps,
} from '../../../dist/qa/walker.js';
import type { Ledger } from '../../../dist/qa/ledger.js';
import { element, inMock, screen, scriptedJudge } from './judgment-fixtures.ts';

const DENY = 'Don’t Allow';
const NOTIFICATIONS = '“rn-dev-agent-test” Would Like to Send You Notifications';
// The frames iOS 27.2 gives the two buttons of the notification prompt on an iPhone 17.
const FRAMES = [
  { x: 57, y: 494, width: 140, height: 48 },
  { x: 205, y: 494, width: 140, height: 48 },
];
const PROOF = { label: DENY, rect: FRAMES[0]! };

type Button = string | { label: string; identifier: string };

// The nodes the runner captured for the iOS notification prompt: a root Alert and its buttons, nothing else.
// More than two buttons stack, as on the location prompt.
function prompt(
  buttons: Button[] = [DENY, 'Allow'],
  title = NOTIFICATIONS,
  behind: DigestEntry[] = [],
): Screen {
  const live = { enabled: true, hittable: true };
  const nodes = [
    {
      ref: '@prompt',
      index: 0,
      depth: 0,
      type: 'Alert',
      label: title,
      rect: { x: 41, y: 344, width: 320, height: 214 },
      ...live,
    },
    ...buttons.map((button, i) => ({
      ref: `@b${i}`,
      index: i + 1,
      parentIndex: 0,
      depth: 1,
      type: 'Button',
      ...(typeof button === 'string' ? { label: button } : button),
      rect: buttons.length === 2 ? FRAMES[i]! : { x: 57, y: 400 + i * 50, width: 288, height: 48 },
      ...live,
    })),
  ];
  return {
    ...joinScreen(nodes, behind, 'dialog'),
    coverage: { native: 'complete', react: 'complete' },
  };
}

const denied = () => screen([element('@status', 'Permission denied', { kind: 'text' })]);
// An app screen whose own control carries the words of the prompt's button.
const appTwin = () => screen([element('@twin', DENY), element('@home', 'Home', { kind: 'text' })]);

const proven = (label = DENY): ActResult => ({
  ok: true,
  proven: true,
  mutation: 'observed',
  dialog: { ...PROOF, label },
});
const refused = (code: string): ActResult => ({
  ok: false,
  proven: false,
  mutation: 'none',
  error: `${code}: the runner refused; nothing was tapped`,
});

interface Sends {
  // Every button tap and ordinary press asked for, whether or not its evidence was still fresh.
  tries: number;
  sent: string[];
  notes: string[];
}

function device(
  render: (state: Sends) => Screen,
  replies: ActResult[] = [proven()],
  options: { expireFirst?: boolean; privacy?: ObservedPrivacy; extra?: Partial<WalkerDeps> } = {},
): { deps: WalkerDeps; state: Sends } {
  const state: Sends = { tries: 0, sent: [], notes: [] };
  let time = 0;
  const act = (what: string, context: Parameters<WalkerDeps['press']>[1]): ActResult => {
    state.tries += 1;
    if (options.expireFirst && state.tries === 1) time += 60_000;
    context.authorize();
    state.sent.push(what);
    return replies[Math.min(state.sent.length, replies.length) - 1]!;
  };
  const deps: WalkerDeps = {
    platform: 'ios',
    judge: scriptedJudge(() => assert.fail('a quoted button needs no model')),
    async captureScreen() {
      time += 100;
      return render(state);
    },
    async press(ref, context, press) {
      const reply = act(`${press?.doubleTap ? 'double ' : ''}press ${ref}`, context);
      // An ordinary press proves nothing about the prompt; its changed screen is what the walk reads next.
      return reply.ok ? { ok: true, proven: false, executed: true } : reply;
    },
    async dialog(action, context) {
      if (typeof action === 'object') return act(`button ${action.button}`, context);
      context.authorize();
      state.sent.push(action);
      return proven();
    },
    async fill() {
      return assert.fail('nothing is typed');
    },
    async scroll() {
      return assert.fail('nothing is scrolled');
    },
    async back() {
      return assert.fail('nothing goes back');
    },
    hideDevMenu: async () => ({ ok: false, proven: false, executed: false }),
    async screenshot(name) {
      return name;
    },
    now: () => time,
    async sleep(ms) {
      time += ms;
    },
    row: () => {},
    note: (line) => {
      state.notes.push(line);
    },
    ...(options.privacy ? { privacy: options.privacy } : {}),
    ...options.extra,
  };
  return { deps, state };
}

function blocks(markdown: string): Block[] {
  const parsed = parsePlan(markdown);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  return parsed.blocks;
}

const TAP = `1. Tap "${DENY}"\n`;
const walk = (
  f: ReturnType<typeof device>,
  markdown = TAP,
  privacy?: ObservedPrivacy,
): Promise<WalkOutcome> =>
  privacy
    ? walkBlock(blocks(markdown)[0]!, f.deps, 0, [], privacy)
    : walkBlock(blocks(markdown)[0]!, f.deps);
const seen = (outcome: WalkOutcome) => renderReason(outcome.failure?.seen ?? '', (text) => text);
const passedRow = (outcome: WalkOutcome) => {
  assert.equal(outcome.block.outcome, 'pass', seen(outcome));
  return outcome.rows.find((row) => row.outcome === 'pass' && row.line === 1)!;
};
const until = (after: Screen) => (state: Sends) => (state.sent.length ? after : prompt());

// The screens a run keeps no words of: an installed app's, under the default policy.
const keepsNoWords = () => {
  const privacy = new ObservedPrivacy();
  privacy.withholdScreens({ cause: 'run-policy', pictures: false });
  return privacy;
};

test('a Tap on a prompt button goes to the runner by its label and passes on the proof', async () => {
  const f = device(until(denied()));
  const row = passedRow(await walk(f));
  assert.deepEqual(f.state.sent, [`button ${DENY}`]);
  assert.deepEqual(row.dialog, PROOF);
  assert.deepEqual(row.selector, { text: DENY });
});

// Intent: the step that closes the keyboard before a Tap checks for itself that the app is in front. The iOS runner
// reports no keyboard under a prompt, so the open keyboard here is made up.
test('a Tap on a prompt button over an open keyboard closes no keyboard of the app behind it', async () => {
  const behind: DigestEntry = {
    role: 'button',
    text: DENY,
    capabilities: { press: true, fill: false },
    firstTouch: 'scroll-view',
  };
  const over = { ...prompt([DENY, 'Allow'], NOTIFICATIONS, [behind]), keyboardVisible: true };
  const f = device((state) => (state.sent.length ? denied() : over));
  f.deps.dismissKeyboard = async (context) => {
    context.authorize();
    f.state.sent.push('close the keyboard');
    return 'js';
  };
  const outcome = await walk(f);
  assert.deepEqual(f.state.sent, [`button ${DENY}`]);
  assert.deepEqual(passedRow(outcome).dialog, PROOF);
});

for (const [name, title, buttons, label] of [
  [
    'a prompt with three buttons',
    'Allow “rn-dev-agent-test” to use your location?',
    ['Allow Once', 'Allow While Using App', DENY],
    'Allow Once',
  ],
  [
    'a prompt in another language',
    '„rn-dev-agent-test“ möchte dir Mitteilungen senden',
    ['Nicht erlauben', 'Erlauben'],
    'Nicht erlauben',
  ],
] as const) {
  test(`a Tap on ${name} taps exactly the quoted button`, async () => {
    const f = device(
      (state) => (state.sent.length ? denied() : prompt([...buttons], title)),
      [proven(label)],
    );
    const row = passedRow(await walk(f, `1. Tap "${label}"\n`));
    assert.deepEqual(f.state.sent, [`button ${label}`]);
    assert.equal(row.dialog?.label, label);
  });
}

for (const [name, reply, reason] of [
  [
    'a tap the runner could not prove',
    {
      ok: false,
      proven: false,
      mutation: 'observed',
      error: 'DIALOG_TAP_UNPROVEN: the named button was tapped but the prompt stayed open',
    },
    /^DIALOG_TAP_UNPROVEN: the named button was tapped but the prompt stayed open; not retrying/,
  ],
  [
    'a reply without proof',
    { ok: true, proven: false, dialog: PROOF },
    /^DIALOG_TAP_UNPROVEN: .*; not retrying/,
  ],
  [
    'a proven reply that names no button',
    { ok: true, proven: true },
    /^DIALOG_TAP_UNPROVEN: .*; not retrying/,
  ],
] as [string, ActResult, RegExp][]) {
  test(`${name} fails after one send, though the next line's screen is already up`, async () => {
    const f = device(until(denied()), [reply]);
    const outcome = await walk(f, `${TAP}2. Wait for "Permission denied" to appear\n`);
    assert.equal(outcome.block.outcome, 'fail');
    assert.equal(outcome.failure?.step, 1);
    assert.match(seen(outcome), reason);
    assert.deepEqual(f.state.sent, [`button ${DENY}`]);
  });
}

test('a prompt that changed before the tap is read once more and its button tapped', async () => {
  const f = device(
    (state) => (state.sent.length > 1 ? denied() : prompt()),
    [refused('SYSTEM_ALERT_CHANGED'), proven()],
  );
  const row = passedRow(await walk(f));
  assert.deepEqual(f.state.sent, [`button ${DENY}`, `button ${DENY}`]);
  assert.deepEqual(row.dialog, PROOF);
});

test('a prompt that was still showing its buttons is the same prompt on the second read', async () => {
  const f = device(
    ({ sent }) => (sent.length > 1 ? denied() : sent.length ? prompt() : prompt([DENY])),
    [refused('SYSTEM_ALERT_CHANGED'), proven()],
  );
  passedRow(await walk(f));
  assert.deepEqual(f.state.sent, [`button ${DENY}`, `button ${DENY}`]);
});

for (const [name, next] of [
  ['the app with a control of the same words', appTwin()],
  ['another prompt with the same button', prompt([DENY, 'Allow'], 'Another prompt')],
  ['the prompt without the button', prompt(['Allow', 'Allow Once'])],
] as [string, Screen][]) {
  test(`after a refused tap, ${name} is left alone and the step fails with the first code`, async () => {
    const f = device(until(next), [refused('SYSTEM_ALERT_CHANGED'), proven()]);
    const outcome = await walk(f);
    assert.equal(outcome.block.outcome, 'fail');
    assert.match(seen(outcome), /^SYSTEM_ALERT_CHANGED/);
    assert.deepEqual(f.state.sent, [`button ${DENY}`]);
  });
}

test('evidence that expires before the tap never turns it into a press on the app', async () => {
  const f = device(({ tries }) => (tries ? appTwin() : prompt()), [proven()], {
    expireFirst: true,
  });
  const outcome = await walk(f);
  assert.equal(outcome.block.outcome, 'fail');
  assert.match(seen(outcome), /gone or changed; nothing was tapped/);
  assert.deepEqual(f.state.sent, []);
});

test('a runner restart before the tap never turns it into a press on the app', async () => {
  let restarts = 0;
  const f = device(
    ({ tries }) => {
      if (!tries) return prompt();
      if (!restarts) throw new NativeCaptureError();
      return appTwin();
    },
    [proven()],
    {
      expireFirst: true,
      extra: {
        recoverRunner: async () => {
          restarts += 1;
          return 'relaunched';
        },
      },
    },
  );
  const outcome = await walk(f);
  assert.equal(restarts, 1);
  assert.equal(outcome.block.outcome, 'fail');
  assert.match(seen(outcome), /gone or changed; nothing was tapped/);
  assert.deepEqual(f.state.sent, []);
});

test('two refused taps end the step with the code, and recovery does not answer the prompt', async () => {
  const f = device(() => prompt(), [refused('SYSTEM_ALERT_BUTTON_NOT_FOUND')]);
  const outcome = await walk(f);
  assert.equal(outcome.block.outcome, 'fail');
  assert.match(seen(outcome), /^SYSTEM_ALERT_BUTTON_NOT_FOUND/);
  assert.deepEqual(f.state.sent, [`button ${DENY}`, `button ${DENY}`]);
});

for (const code of ['RN_FAST_RUNNER_STALE', 'SYSTEM_ALERT_BUTTON_AMBIGUOUS']) {
  test(`${code} ends the step at once`, async () => {
    const f = device(() => prompt(), [refused(code)]);
    const outcome = await walk(f);
    assert.equal(outcome.block.outcome, 'fail');
    assert.match(seen(outcome), new RegExp(`^${code}`));
    assert.doesNotMatch(seen(outcome), /two attempts/);
    assert.deepEqual(f.state.sent, [`button ${DENY}`]);
  });
}

test('a Double tap on a prompt button is refused before anything is sent', async () => {
  const doubled = async () => {
    const f = device(until(denied()));
    const outcome = await walk(f, '1. Double tap "Allow"\n');
    assert.equal(outcome.failure?.step, 1);
    assert.deepEqual(f.state.sent, []);
    return outcome.refusal;
  };
  const refusal = {
    code: 'DOUBLE_TAP_UNSUPPORTED',
    message: "a system prompt's buttons take a single press; nothing was sent.",
  };
  assert.deepEqual(await doubled(), refusal);
  // A mocked run's advice is picked from this word, never from the message.
  assert.deepEqual(await inMock(doubled), { ...refusal, remedy: 'double-prompt' });
});

test("the prompt's title is not a button: the step fails and nothing answers the prompt", async () => {
  const f = device(until(denied()));
  const outcome = await walk(f, `1. Tap "${NOTIFICATIONS}"\n`);
  assert.equal(outcome.block.outcome, 'fail');
  assert.match(seen(outcome), /quote one of the prompt's buttons/);
  assert.deepEqual(f.state.sent, []);
});

test('Tap "Allow" does not match a prompt that has no button of exactly that name', async () => {
  const f = device((state) => (state.sent.length ? denied() : prompt(['Allow Once', DENY])));
  const outcome = await walk(f, '1. Tap "Allow"\n');
  assert.equal(outcome.block.outcome, 'fail');
  assert.match(seen(outcome), /^TARGET_NOT_FOUND/);
  assert.deepEqual(f.state.sent, ['dismiss']);
});

const DENY_BY_ID = '1. Tap "deny-button"\n';
const withIds = () => prompt([{ label: DENY, identifier: 'deny-button' }, 'Allow']);

test('a run that keeps no screen words masks the label of a button the plan names by testID', async () => {
  const privacy = keepsNoWords();
  const f = device((state) => (state.sent.length ? denied() : withIds()), [proven()], { privacy });
  const row = passedRow(await walk(f, DENY_BY_ID, privacy));
  assert.deepEqual(f.state.sent, [`button ${DENY}`]);
  assert.deepEqual(row.dialog, { label: '•••', rect: PROOF.rect });
  const note = f.state.notes.find((line) => line.startsWith('dialog-tap '));
  assert.ok(note);
  assert.doesNotMatch(note, /Allow/);
});

test('such a run names the button when the plan quotes it', async () => {
  const privacy = keepsNoWords();
  const f = device(until(denied()), [proven()], { privacy });
  const row = passedRow(await walk(f, TAP, privacy));
  assert.deepEqual(row.dialog, PROOF);
  assert.deepEqual(row.selector, { text: DENY });
});

// QARE-1712: reports and logs hide a part of a typed password in any letter case, here "All" for a typed "all".
test('a run masks a quoted button whose label shows a typed password part in other letter case', async () => {
  const label = 'Allow Once';
  const tap = async (typed: string) => {
    const privacy = new ObservedPrivacy([typed]);
    privacy.concealFallback(typed, true);
    privacy.didFill(typed);
    const f = device(
      (state) => (state.sent.length ? denied() : prompt([label, DENY])),
      [proven(label)],
      { privacy },
    );
    const plan = `### Permit\n\n1. Tap "${label}"\n✓ "Permission denied"\n`;
    const ledger = (await runPlan(blocks(plan), f.deps)) as Ledger;
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.deepEqual(f.state.sent, [`button ${label}`]);
    return { printed: JSON.stringify([ledger.steps, f.state.notes]), row: ledger.steps[0]! };
  };
  const hidden = await tap('allan-9x');
  assert.doesNotMatch(hidden.printed, /Allow/);
  assert.equal(hidden.row.dialog?.label, '•••');
  const shown = await tap('kim-9x');
  assert.deepEqual(shown.row.selector, { text: label });
  assert.equal(shown.row.dialog?.label, label);
});

test('such a run keeps the label out of the failure of an unproven tap', async () => {
  const privacy = keepsNoWords();
  const f = device(
    (state) => (state.sent.length ? denied() : withIds()),
    [{ ok: true, proven: false, dialog: PROOF }],
    { privacy },
  );
  const outcome = await walk(f, DENY_BY_ID, privacy);
  assert.equal(outcome.block.outcome, 'fail');
  assert.doesNotMatch(seen(outcome), /Allow/);
});

test("such a run still names a dialog line's button, one of QaReN's own words", async () => {
  const privacy = keepsNoWords();
  const f = device(until(denied()), [proven()], { privacy });
  const row = passedRow(await walk(f, '1. Dismiss the permission dialog\n', privacy));
  assert.deepEqual(f.state.sent, ['dismiss']);
  assert.deepEqual(row.dialog, PROOF);
});

const SAVED = `## QA\n\n### Decline\n\n${TAP}✓ "Permission denied"\n`;
const TAP_LINE = 5;
const actionFile = (root: string) => join(root, '.qaren', 'actions', 'decline.yaml');

function store(): BlockStore {
  const appRoot = mkdtempSync(join(tmpdir(), 'qaren-prompt-tap-'));
  mkdirSync(join(appRoot, '.qaren'));
  return { appRoot, platform: 'ios', appId: 'com.example.app' };
}

async function saved(first: () => Screen, selector: RegExp): Promise<BlockStore> {
  const kept = store();
  const f = device((state) => (state.sent.length ? denied() : first()));
  const ledger = (await runPlan(blocks(SAVED), f.deps, [], kept)) as Ledger;
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.match(readFileSync(actionFile(kept.appRoot), 'utf8'), selector);
  return kept;
}

test('a saved Tap on a prompt button replays through the same proof', async () => {
  const kept = await saved(() => prompt(), /- tapOn: \{ text: "Don’t Allow" \}/);
  const f = device(until(denied()));
  const ledger = (await runPlan(blocks(SAVED), f.deps, [], kept)) as Ledger;
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.equal(ledger.path, 'replay');
  assert.deepEqual(f.state.sent, [`button ${DENY}`]);
  assert.deepEqual(ledger.steps.find((row) => row.line === TAP_LINE)?.dialog, PROOF);
});

test('a saved Tap whose prompt went away is not walked again on the app', async () => {
  const kept = await saved(withIds, /- tapOn: \{ id: "deny-button" \}/);
  const f = device(({ tries }) => (tries ? appTwin() : withIds()), [proven()], {
    expireFirst: true,
  });
  const ledger = (await runPlan(blocks(SAVED), f.deps, [], kept)) as Ledger;
  assert.equal(ledger.verdict, 'FAIL');
  assert.equal(ledger.path, 'replay');
  assert.deepEqual(f.state.sent, []);
});

// AI-643: a plan may type the straight apostrophe where iOS shows the curly one.
const STRAIGHT = `1. Tap "Don't Allow"\n`;

test('a straight apostrophe in the plan taps the button iOS writes with a curly one', async () => {
  const f = device(until(denied()));
  const row = passedRow(await walk(f, STRAIGHT));
  assert.deepEqual(f.state.sent, [`button ${DENY}`]);
  assert.deepEqual(row.dialog, PROOF);
  assert.deepEqual(row.selector, { text: DENY });
});

test('the wait after launch finds a prompt that comes up during it, in either spelling', async () => {
  let reads = 0;
  const f = device(({ sent }) => {
    if (sent.length) return denied();
    reads += 1;
    return reads > 3 ? prompt() : screen([element('@home', 'Home', { kind: 'text' })]);
  });
  const ledger = (await runPlan(blocks(`### Decline\n\n${STRAIGHT}`), f.deps)) as Ledger;
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(f.state.sent, [`button ${DENY}`]);
});

test("a run that keeps no screen words names the button in the prompt's own spelling", async () => {
  const privacy = keepsNoWords();
  const f = device(until(denied()), [proven()], { privacy });
  const row = passedRow(await walk(f, STRAIGHT, privacy));
  assert.deepEqual(f.state.sent, [`button ${DENY}`]);
  assert.deepEqual(row.dialog, PROOF);
  assert.deepEqual(row.selector, { text: DENY });
});

test('a check continued from a private run keeps the button in its ledger and its saved block', async () => {
  const kept = store();
  const privacy = new ObservedPrivacy();
  privacy.inheritHistory();
  const f = device(until(denied()), [proven()], { privacy });
  const plan = SAVED.replace(TAP, STRAIGHT);
  const ledger = (await runPlan(blocks(plan), f.deps, [], kept)) as Ledger;
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(f.state.sent, [`button ${DENY}`]);
  const row = ledger.steps.find((step) => step.line === TAP_LINE);
  assert.deepEqual(row?.dialog, PROOF);
  assert.deepEqual(row?.selector, { text: DENY });
  assert.match(
    readFileSync(actionFile(kept.appRoot), 'utf8'),
    /- tapOn: \{ text: "Don’t Allow" \}/,
  );
});

test('the spelling is not relaxed on an app screen', async () => {
  const f = device(() => screen([element('@list', 'Today’s list')]));
  const outcome = await walk(f, `1. Tap "Today's list"\n`);
  assert.equal(outcome.block.outcome, 'fail');
  assert.match(seen(outcome), /^TARGET_NOT_FOUND/);
  assert.deepEqual(f.state.sent, []);
});

test('a prompt that shows both spellings gets the one the plan quotes', async () => {
  const f = device(
    (state) => (state.sent.length ? denied() : prompt([DENY, "Don't Allow"])),
    [proven("Don't Allow")],
  );
  passedRow(await walk(f, STRAIGHT));
  assert.deepEqual(f.state.sent, ["button Don't Allow"]);
});

test('a saved label is compared exactly: the other apostrophe walks the line again', async () => {
  const kept = await saved(() => prompt(), /- tapOn: \{ text: "Don’t Allow" \}/);
  const f = device(
    (state) => (state.sent.length ? denied() : prompt(["Don't Allow", 'Allow'])),
    [proven("Don't Allow")],
  );
  const ledger = (await runPlan(blocks(SAVED), f.deps, [], kept)) as Ledger;
  assert.equal(ledger.path, `replay→walk@${TAP_LINE}`);
  assert.deepEqual(f.state.sent, ["button Don't Allow"]);
});

test('Android keeps comparing the label exactly: recovery declines the prompt', async () => {
  const f = device(until(denied()), [proven()], { extra: { platform: 'android' } });
  const outcome = await walk(f, STRAIGHT);
  assert.equal(outcome.block.outcome, 'fail');
  assert.match(seen(outcome), /^TARGET_NOT_FOUND/);
  assert.deepEqual(f.state.sent, ['dismiss']);
});
