import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runPlan, walkBlock } from '../../../dist/qa/walker.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { NativeCaptureError } from '../../../dist/qa/capture.js';
import { QaDispatchError } from '../../../dist/domain/qa-dispatch.js';
import { element, inMock, screen, scriptedJudge, walker } from './judgment-fixtures.ts';

// Red-first: the module is absent on the base.
const operations: Record<string, any> =
  await import('../../../dist/domain/android-front-operation.js').catch(() => ({}));

const PROMPT_FRONT = {
  clause: '; front: system-dialog (com.android.vending)',
  refusal: {
    code: 'ANDROID_WALK_PLAY_PROTECT_IN_FRONT',
    message: 'front: system-dialog (com.android.vending); reason: play-protect-prompt',
  },
};

const draft = () => screen([element('@save', 'Save', { testID: 'save' })]);
const review = () =>
  screen([element('@save2', 'Save', { testID: 'save' }), element('@t', 'Review')]);

type Recovery = { kind: string; declined?: boolean; reason?: string; front?: unknown };

function android(
  screens = [draft()],
  recovery: Recovery[] = [{ kind: 'restored', declined: true }],
) {
  const f = walker(
    screens,
    scriptedJudge(() => ({})),
  );
  f.deps.platform = 'android';
  const notes: string[] = [];
  const cuts: (string | undefined)[] = [];
  let recoveries = 0;
  let names = 0;
  f.deps.note = (line) => notes.push(line);
  f.deps.failureFront = async () => {
    names++;
    return PROMPT_FRONT;
  };
  f.deps.recoverFront = async ({ marker, cut }) => {
    const result = recovery[recoveries++] ?? { kind: 'restored', declined: true };
    if (result.kind === 'not-applicable') return result;
    if (result.kind === 'restored' && !result.declined && !marker)
      return { kind: 'not-applicable' };
    cuts.push(cut());
    return result;
  };
  return {
    f,
    notes,
    cuts,
    counts: () => ({ recoveries, names }),
  };
}

const stopAtEdge = (context, mutation = 'none') => {
  context.authorize();
  context.refuseFrontEdge(mutation);
};

async function run(f, plan: string) {
  return runPlan(parsePlan(plan).blocks!, f.deps);
}

test('W1: a Tap stopped at the input edge declines once, renews on a fresh read and sends once', async () => {
  const { f, notes, cuts, counts } = android();
  const sends: string[] = [];
  f.deps.press = async (ref, context) => {
    sends.push(ref);
    if (sends.length === 1) stopAtEdge(context);
    context.authorize();
    context.settleSend?.('completed');
    return { ok: true, proven: true };
  };
  const result = await run(f, '1. Tap "Save"');
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.equal(sends.length, 2);
  assert.deepEqual(cuts, ['restartable']);
  assert.equal(counts().recoveries, 1);
  const retry = result.steps.find((row) => row.outcome === 'retry');
  assert.match(retry?.reason ?? '', /Play Protect.*answered "Don't send"/);
  assert.ok(
    notes.includes(
      'play-protect-recovery scope=item line=1 cut=restartable result=restored proof=none',
    ),
    notes.join('\n'),
  );
});

test('W1: a prompt already gone when the host looks renews once with no decline and no name', async () => {
  const { f, counts } = android([draft()], [{ kind: 'restored', declined: false }]);
  const sends: string[] = [];
  f.deps.press = async (ref, context) => {
    sends.push(ref);
    if (sends.length === 1) stopAtEdge(context);
    context.authorize();
    return { ok: true, proven: true };
  };
  const result = await run(f, '1. Tap "Save"');
  assert.equal(result.verdict, 'PASS');
  assert.equal(sends.length, 2);
  assert.deepEqual(counts(), { recoveries: 1, names: 0 });
  const retry = result.steps.find((row) => row.outcome === 'retry');
  assert.ok(retry, JSON.stringify(result.steps));
  assert.doesNotMatch(retry.reason ?? '', /Play Protect|Don't send/);
  assert.match(retry.reason ?? '', /before the step sent anything/);
});

test('W2: a guarded read refused for a foreign front takes its read again and sends once', async () => {
  const { f, counts } = android();
  let captures = 0;
  const original = f.deps.captureScreen;
  f.deps.captureScreen = async (options) => {
    if (++captures === 1) {
      operations.markAndroidFrontStop?.();
      throw new NativeCaptureError();
    }
    return original(options);
  };
  const sends: string[] = [];
  f.deps.press = async (ref, context) => {
    sends.push(ref);
    context.authorize();
    return { ok: true, proven: true };
  };
  const result = await run(f, '1. Tap "Save"');
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.equal(sends.length, 1);
  assert.equal(counts().recoveries, 1);
});

test('W2: a second foreign front after the one recovery gets the 2a name and no second decline', async () => {
  const { f, counts } = android();
  const sends: string[] = [];
  f.deps.press = async (ref, context) => {
    sends.push(ref);
    stopAtEdge(context);
    return { ok: true, proven: true };
  };
  const result = await run(f, '1. Tap "Save"');
  assert.equal(result.verdict, 'REFUSED', JSON.stringify(result));
  assert.equal(result.code, 'ANDROID_WALK_PLAY_PROTECT_IN_FRONT');
  assert.equal(sends.length, 2);
  assert.deepEqual(counts(), { recoveries: 1, names: 1 });
});

test('W3: a sent Tap is proven by two fresh successor reads and is never sent again', async () => {
  const { f, notes, cuts } = android([draft(), review(), review(), review()]);
  let captures = 0;
  const original = f.deps.captureScreen;
  f.deps.captureScreen = async (options) => {
    if (++captures === 2) {
      operations.markAndroidFrontStop?.();
      throw new NativeCaptureError();
    }
    return original(options);
  };
  const sends: string[] = [];
  f.deps.press = async (ref, context) => {
    sends.push(ref);
    context.authorize();
    context.settleSend?.('completed');
    return { ok: true, proven: true };
  };
  const result = await run(f, '1. Tap "Save"\n✓ "Review"');
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.equal(sends.length, 1);
  assert.deepEqual(cuts, ['verify-only']);
  assert.ok(
    notes.includes(
      'play-protect-recovery scope=item line=1 cut=verify-only result=restored proof=press-successor',
    ),
    notes.join('\n'),
  );
});

for (const [name, screens] of [
  ['one positive read', [draft(), draft(), draft(), review(), draft(), draft()]],
  ['an already-present successor', [review(), review(), review(), review(), review()]],
] as const) {
  test(`W3: ${name} keeps the original uncertainty and sends once`, async () => {
    const { f } = android([...screens]);
    let captures = 0;
    const original = f.deps.captureScreen;
    f.deps.captureScreen = async (options) => {
      if (++captures === 2) {
        operations.markAndroidFrontStop?.();
        throw new NativeCaptureError();
      }
      return original(options);
    };
    const sends: string[] = [];
    f.deps.press = async (ref, context) => {
      sends.push(ref);
      context.authorize();
      context.settleSend?.('completed');
      return { ok: true, proven: true };
    };
    const result = await run(f, '1. Tap "Save"\n✓ "Review"');
    assert.notEqual(result.verdict, 'PASS');
    assert.equal(sends.length, 1);
  });
}

test('W4: a replay selector miss after a cut ends terminal with no rewalk; an uncut miss still rewalks', async () => {
  for (const cut of [true, false]) {
    const { f } = android([draft(), screen([element('@x', 'Other')])]);
    const sends: string[] = [];
    f.deps.press = async (ref, context) => {
      sends.push(ref);
      if (cut) stopAtEdge(context);
      context.authorize();
      return { ok: true, proven: true };
    };
    if (!cut) f.deps.captureScreen = async () => screen([element('@x', 'Other')]);
    const block = parsePlan('1. Tap "save"').blocks![0];
    block.items[0].target.exact = 'id';
    const outcome = await walkBlock(block, f.deps, 0, [], undefined, undefined, { mode: 'replay' });
    assert.equal(outcome.block.outcome, 'fail', JSON.stringify(outcome));
    if (cut) {
      assert.equal(outcome.miss, undefined, JSON.stringify(outcome));
      assert.doesNotMatch(JSON.stringify(outcome.rows), /re-?walk/i);
      assert.equal(sends.length, 1);
    } else {
      assert.equal(outcome.miss, 1, JSON.stringify(outcome));
      assert.equal(sends.length, 0);
    }
  }
});

test('W5: a completed Fill whose settle was cut is passed only by the original exact verifier', async () => {
  for (const verdict of ['exact', 'uncertain']) {
    const input = screen([element('@name', 'Name', { kind: 'input', testID: 'name' })]);
    const { f, notes } = android([input, input, input, input]);
    let captures = 0;
    const original = f.deps.captureScreen;
    let verifies = 0;
    f.deps.captureScreen = async (options) => {
      if (++captures === 2) {
        operations.markAndroidFrontStop?.();
        throw new NativeCaptureError();
      }
      return original(options);
    };
    const writes: string[] = [];
    f.deps.fill = async (ref, text, context) => {
      writes.push(ref);
      operations.currentAndroidFrontOperation?.()?.registerFillVerifier(async () => {
        verifies++;
        return verdict;
      });
      context.authorize();
      context.settleSend?.('completed');
      return { ok: true, proven: true };
    };
    const result = await run(f, '1. Fill "Name" with "synthetic"');
    assert.equal(writes.length, 1);
    assert.equal(verifies, 1);
    if (verdict === 'exact') {
      assert.equal(result.verdict, 'PASS', JSON.stringify(result));
      assert.ok(
        notes.some((line) => line.endsWith('proof=native-fill-exact')),
        notes.join('\n'),
      );
    } else assert.notEqual(result.verdict, 'PASS');
  }
});

test('W6: a Back stopped at the edge before sending is sent once after recovery', async () => {
  const { f } = android();
  let backs = 0;
  f.deps.back = async (context) => {
    backs++;
    if (backs === 1) stopAtEdge(context);
    context.authorize();
    return { ok: true, proven: true };
  };
  const result = await run(f, '1. Go back');
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.equal(backs, 2);
});

test('W6: a possibly sent Back with no authored successor keeps its uncertainty without a new Back', async () => {
  const { f } = android();
  let backs = 0;
  f.deps.back = async (context) => {
    backs++;
    stopAtEdge(context, 'possible');
    return { ok: true, proven: true };
  };
  const result = await run(f, '1. Go back');
  assert.equal(result.verdict, 'FAIL', JSON.stringify(result));
  assert.equal(backs, 1);
});

for (const reason of ['runner-stale', 'not-closed', 'unproven']) {
  test(`W8: a held recovery (${reason}) names the front with its fixed reason and sends nothing more`, async () => {
    const sends: string[] = [];
    const held = () => {
      const { f, notes } = android([draft()], [{ kind: 'held', reason, front: PROMPT_FRONT }]);
      f.deps.press = async (ref, context) => {
        sends.push(ref);
        stopAtEdge(context);
        return { ok: true, proven: true };
      };
      return { f, notes };
    };
    const { f, notes } = held();
    const result = await run(f, '1. Tap "Save"');
    assert.equal(result.verdict, 'REFUSED', JSON.stringify(result));
    assert.equal(result.code, 'ANDROID_WALK_PLAY_PROTECT_IN_FRONT');
    assert.equal(
      result.message,
      `front: system-dialog (com.android.vending); reason: play-protect-prompt; hold: ${reason}`,
    );
    assert.equal(sends.length, 1);
    assert.ok(notes.some((line) => line.includes('result=held')));
    assert.ok(!('remedy' in result));
    // A mocked run's advice is picked from this word, never from the message.
    const mocked = await inMock(() => run(held().f, '1. Tap "Save"'));
    assert.equal(mocked.remedy, reason === 'runner-stale' ? 'stale-front' : undefined);
  });
}

test('W10: iOS and a cancelled run never ask for recovery', async () => {
  for (const platform of ['ios', 'android']) {
    const { f, counts } = android();
    f.deps.platform = platform;
    if (platform === 'android') f.deps.cancelled = () => true;
    f.deps.press = async (_ref, context) => {
      context.authorize();
      throw new QaDispatchError('ACTION_CONTEXT_CHANGED');
    };
    await run(f, '1. Tap "Save"');
    assert.equal(counts().recoveries, 0);
  }
});
