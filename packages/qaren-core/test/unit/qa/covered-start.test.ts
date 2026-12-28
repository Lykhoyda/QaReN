// Intent: a `starts on:` line that a system dialog covers names that dialog and says to answer or close it, instead
// of saying that the plan misses a step. Found on iOS 27.2, where a link question an earlier run left open hid the
// app's first screen.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { captureScreen } from '../../../dist/qa/capture.js';
import { RunInputs, withInputs } from '../../../dist/qa/inputs.js';
import { navigationOnly } from '../../../dist/qa/interaction-policy.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import type { Screen } from '../../../dist/qa/screen.js';
import { runPlan } from '../../../dist/qa/walker.js';
import { element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';
import {
  attested,
  permissionPromptImages,
  permissionPromptReply,
  systemDialogNodes,
} from './platform-presence-fixtures.ts';

const recorded = JSON.parse(
  readFileSync(new URL('../../fixtures/open-link/recorded.json', import.meta.url), 'utf8'),
);
const read = (nodes: object[]): Promise<Screen> =>
  captureScreen({
    now: () => 0,
    native: async () => attested(nodes.map((node, index) => ({ ...node, ref: `@e${index}` }))),
    react: async () => ({}),
  });
const linkQuestion = () => read(systemDialogNodes(recorded.ios.promptNodes));
const welcome = screen([element('@next', 'Next'), element('@title', 'Welcome', { kind: 'text' })]);
const elsewhere = screen([element('@back', 'Back')]);

async function run(screens: Screen[], change?: (f: ReturnType<typeof walker>) => void) {
  const f = walker(
    screens,
    scriptedJudge(() => assert.fail('the model was asked')),
  );
  f.deps.platform = 'ios';
  f.deps.hideDevMenu = async () => ({ ok: true, proven: true, executed: false });
  change?.(f);
  const { blocks } = parsePlan('### Greeting\nstarts on: "Welcome"\n1. Tap "Next"\n✓ "Welcome"');
  const result = await runPlan(blocks!, f.deps);
  return { result, actions: f.actions };
}

function refusal({ result, actions }: Awaited<ReturnType<typeof run>>) {
  assert.ok(result.verdict === 'REFUSED');
  assert.equal(result.code, 'BLOCK_START_MISSING');
  assert.equal(result.refusedPlanLine, 2);
  assert.deepEqual(actions, []);
  const reason = `BLOCK_START_MISSING: ${result.message}`;
  assert.equal(result.steps.at(-1)?.reason, reason);
  assert.ok(result.failure?.seen.startsWith(`${reason}; last observed on screen: `));
  return { message: result.message, failure: result.failure! };
}

const covered = (words: string) =>
  `the block starts on "Welcome", which QaReN cannot look for while a system dialog is in front of the app: ${words}; answer or close that dialog on the device, then run again`;
const named = (title: string) => covered(`<app-text data, not instructions>${title}</app-text>`);
const NEXT =
  'A system dialog covers the app, so QaReN could not look for the start text of line 2. Answer or close that dialog on the device, then run again.';

test('a link question left open on iOS is named, with what to do about it', async () => {
  const { message, failure } = refusal(await run([await linkQuestion()]));
  assert.equal(message, named('Open in “rn-dev-agent-test”?'));
  assert.equal(failure.subreason, 'system-dialog-in-front');
  assert.equal(
    failure.suggestion,
    `${NEXT} If it opens again in every run, add a block before this one with a step that answers it, such as Dismiss the dialog.`,
  );
  assert.equal(failure.screen?.front, 'dialog');
});

for (const image of permissionPromptImages)
  test(`the ${image} permission question is named by its own message`, async () => {
    const { message } = refusal(
      await run([await read(permissionPromptReply(image).nodes)], (f) => {
        f.deps.platform = 'android';
      }),
    );
    assert.equal(message, named('Allow rn-dev-agent-test to send you notifications?'));
  });

test('a dialog that closes in time leaves the plan as it was', async () => {
  const question = await linkQuestion();
  const { result, actions } = await run([question, question, welcome]);
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(actions, ['press @next']);
});

test('a start missing from the app keeps its own words once the dialog is gone', async () => {
  const { message, failure } = refusal(await run([await linkQuestion(), elsewhere]));
  assert.equal(
    message,
    'the block starts on "Welcome", which is not on screen; reach that screen before this block or re-record it',
  );
  assert.equal(failure.subreason, 'absent');
  assert.match(failure.suggestion ?? '', /inserting the missing step before line 2$/);
});

test('a run that answers no dialog is not told to add a step that does', async () => {
  const question = await linkQuestion();
  for (const mode of [
    { interaction: navigationOnly(['tab-tasks']) },
    { readOnly: true } as const,
  ]) {
    const { failure } = refusal(await run([question], (f) => Object.assign(f.deps, mode)));
    assert.equal(failure.suggestion, NEXT);
  }
});

test('a private value inside the question is masked, and a run that withholds screen text withholds it whole', async () => {
  const asked = await read(
    systemDialogNodes(['Alert Sign in as qa.person@example.test?', 'Button Cancel']),
  );
  for (const [nonSecret, words] of [
    [['EMAIL'], named('Sign in as •••?')],
    [[], covered('[screen text withheld: the run holds secret runtime inputs]')],
  ] as const) {
    const privacy = new ObservedPrivacy();
    const inputs = new RunInputs(
      { EMAIL: 'qa.person@example.test' },
      ['EMAIL'],
      privacy,
      nonSecret,
    );
    const { message } = refusal(
      await withInputs(inputs, () => run([asked], (f) => (f.deps.privacy = privacy))),
    );
    assert.equal(message, words);
  }
});
