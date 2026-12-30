// Intent: a "not on screen" check compares its quoted words with hidden views inside the app and gets only codes
// back, never a view's words; a hidden view QaReN cannot read never proves absence.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { captureQaReact } from '../../../dist/qa/react-capture.js';
import { absentWordsRequest } from '../../../dist/qa/absent-words.js';
import { absenceEvidence } from '../../../dist/qa/evidence.js';
import { validateReactHostEvidence } from '../../../dist/qa/screen.js';
import { element } from './judgment-fixtures.ts';
import { createSandbox } from '../helpers/inject-harness.js';

type Props = Record<string, unknown>;
interface Fiber {
  tag: number;
  type: unknown;
  memoizedProps: unknown;
  memoizedState?: unknown;
  stateNode: any;
  return: Fiber | null;
  child: Fiber | null;
  sibling: Fiber | null;
}
function fiber(tag: number, type: unknown, props: unknown, children: Fiber[] = []): Fiber {
  const node: Fiber = {
    tag,
    type,
    memoizedProps: props,
    stateNode: null,
    return: null,
    child: children[0] ?? null,
    sibling: null,
  };
  children.forEach((child, i) => {
    child.return = node;
    child.sibling = children[i + 1] ?? null;
  });
  return node;
}
const raw = (t: string) => fiber(6, null, t);
const host = (type: string, props: Props = {}, children: Fiber[] = []) => {
  const node = fiber(5, type, props, children);
  node.stateNode = { measureInWindow: (cb: (...r: number[]) => void) => cb(10, 20, 200, 40) };
  return node;
};
const text = (words: string, props: Props = {}, ...more: Fiber[]) =>
  host('RCTText', props, [raw(words), ...more]);
const wrap = (props: Props, ...children: Fiber[]) =>
  fiber(0, { displayName: 'Card' }, props, children);
const hidden = (...children: Fiber[]) =>
  host('RCTView', { accessibilityElementsHidden: true }, children);

async function begin(absent: string | undefined, ...roots: Fiber[]) {
  return beginOn(undefined, absent, ...roots);
}
async function beginOn(
  platform: string | undefined,
  absent: string | undefined,
  ...roots: Fiber[]
) {
  return capture('', platform, absent, roots);
}
// `before` runs in the app's own context, ahead of the read.
async function capture(
  before: string,
  platform: string | undefined,
  absent: string | undefined,
  roots: Fiber[],
) {
  const current = roots.map((root) => ({ current: root }));
  const sandbox = createSandbox();
  Object.assign(sandbox, {
    __REACT_DEVTOOLS_GLOBAL_HOOK__: {
      renderers: new Map([[1, {}]]),
      getFiberRoots: (id: number) => new Set(id === 1 ? current : []),
    },
  });
  const args = absent === undefined ? 'true' : `true, ${absentWordsRequest(absent, platform)}`;
  const { default: vm } = await import('node:vm');
  vm.runInContext(before, sandbox);
  const started = vm.runInContext(`__QAREN.beginQaCapture(${args})`, sandbox);
  await new Promise((r) => setTimeout(r, 5));
  const reply =
    started.state === 'pending'
      ? vm.runInContext(`__QAREN.readQaCapture(${JSON.stringify(started.id)})`, sandbox)
      : started;
  assert.equal(reply.state, 'ready');
  return { tree: JSON.parse(reply.tree), wire: reply.tree as string };
}
// Intent: the app may answer for a view in plain sight only on iOS, only on a screen with a view that has a testID and no
// size, and only with a code: it holds the words, it does not, or no answer where the app cannot read it.
test('the app answers for shown views only on iOS beside a view without a size, and with a code', async () => {
  const shown = () => [
    host('RCTSinglelineTextInputView', { placeholder: 'Card declined', text: '', value: '' }),
    host('RCTMultilineTextInputView', { text: 'Dear Sam', value: 'Dear Sam' }),
    host('RNSScreenStackHeaderConfig', { title: 'My cards' }),
    host('RNSTabsScreenIOS', { title: 'Card declined' }),
    host('RCTSwitch', { accessibilityValue: { text: 'Paused' } }),
    host('RCTRefreshControl', { title: 'Loading' }),
    host('RCTView', { accessibilityLabel: 'Card declined' }),
    host('RCTView', { accessibilityLabel: 'Card' }),
    host('RCTView', { accessibilityValue: { text: { id: 1 } } }),
    host('RCTText', {}, [raw('Copper '), host('RCTVirtualText', {}, [raw('total')])]),
    text('Copper total', { adjustsFontSizeToFit: true }),
  ];
  const flat = (type: string) => {
    const node = host(type, { testID: 'flat' });
    node.stateNode = { measureInWindow: (cb: (...r: number[]) => void) => cb(10, 20, 374, 0) };
    return node;
  };
  const sent = async (platform: string, ...beside: Fiber[]) => {
    const { tree, wire } = await beginOn(
      platform,
      'Card declined',
      host('RCTView', {}, [...beside, ...shown()]),
    );
    for (const words of ['Card declined', 'Dear Sam', 'My cards', 'Paused', 'Loading'])
      assert.equal(wire.includes(words), false, words);
    // Past the wrapper and the view beside which the rule holds; hosts come level by level, so a nested text is last.
    return tree.hostEvidence.hosts.slice(1 + beside.length).map((h: Props) => h.words);
  };
  const none = Array(12).fill(undefined);
  assert.deepEqual(await sent('ios', flat('RCTRefreshControl')), [
    'match',
    'unread',
    'clear',
    'match',
    'clear',
    'clear',
    'match',
    'clear',
    // What the app cannot read gets no answer, and a nested text's words are its owner's.
    undefined,
    'clear',
    undefined,
    undefined,
  ]);
  assert.deepEqual(await sent('ios'), none);
  assert.deepEqual(await sent('ios', flat('RCTText')), none);
  assert.deepEqual(await sent('android', flat('RCTRefreshControl')), none);
});

// A reply without what may differ from a read that asked nothing: the answers and the timing.
const unanswered = (tree: any) => {
  for (const h of tree.hostEvidence.hosts) delete h.words;
  tree.hostEvidence.typography.durationMs = 0;
  delete tree.verdict?.ageMs;
  return tree;
};

const flatView = () => {
  const node = host('RCTView', { testID: 'flat' });
  node.stateNode = { measureInWindow: (cb: (...r: number[]) => void) => cb(10, 20, 374, 0) };
  return node;
};

// Intent: for a field an accessible view holds, the iOS app answers on any screen, with a code and never its words.
test('a field in an accessible view answers only a code, and only on iOS', async () => {
  const group = (field: Fiber) => host('RCTView', { accessible: true }, [field]);
  const bare = () =>
    host('RCTSinglelineTextInputView', { placeholder: 'Card declined', text: '', value: '' });
  const seen = await beginOn('ios', 'Card declined', group(bare()));
  assert.equal(seen.wire.includes('Card declined'), false);
  assert.deepEqual(
    seen.tree.hostEvidence.hosts.map((h: Props) => h.words),
    [undefined, 'match'],
  );
  // The React component around the native field passes its props on, as React Native's TextInput does.
  const composite = () => {
    const props = { 'aria-label': 'Harbor invoice', text: 'Dear Sam', value: 'Dear Sam' };
    const field = host('RCTSinglelineTextInputView', props);
    return host('RCTView', { accessible: true, onClick: () => undefined }, [wrap(props, field)]);
  };
  const asked = await beginOn('ios', 'Harbor invoice', composite());
  const today = await beginOn('ios', undefined, composite());
  for (const words of ['Dear Sam', 'Harbor invoice'])
    assert.equal(asked.wire.includes(words), false, words);
  assert.equal(asked.tree.hostEvidence.hosts.at(-1).words, 'match');
  assert.deepEqual(unanswered(asked.tree), unanswered(today.tree));
  for (const [platform, under] of [
    ['ios', host('RCTView', {}, [bare()])],
    ['android', group(bare())],
  ] as const) {
    const reply = await beginOn(platform, 'Card declined', under);
    assert.deepEqual(
      reply.tree.hostEvidence.hosts.map((h: Props) => h.words),
      [undefined, undefined],
      platform,
    );
  }
});

// Intent: a text the app joins inside itself answers with one of two codes or not at all, and adds nothing else to
// the reply.
test('a text on an animated page answers only a code or nothing, joined or unreadable alike', async () => {
  const unreadableStyle = () =>
    host('RCTText', {
      children: 'Walnut deal',
      get fontSizeMultiplier(): number {
        throw new Error('unreadable');
      },
    });
  const pages: Array<[string, Fiber[], unknown[]]> = [
    ['read alone', [text('Pewter total'), text('Report saved')], ['clear', 'match']],
    ['split over two texts', [text('Report'), text('saved')], [undefined, undefined]],
    ['a style that throws', [unreadableStyle()], [undefined]],
  ];
  for (const [name, under, expected] of pages)
    for (const platform of ['ios', 'android']) {
      for (const beside of [[flatView()], []]) {
        const { tree, wire } = await beginOn(
          platform,
          'Report saved',
          host('RCTView', {}, [...beside, wrap({ entering: {} }, host('RCTView', {}, under))]),
        );
        // Past the outer view, the flat one and the animated view that holds the texts.
        const answers = tree.hostEvidence.hosts.slice(2 + beside.length).map((h: Props) => h.words);
        const unasked = await beginOn(
          platform,
          undefined,
          host('RCTView', {}, [...beside, wrap({ entering: {} }, host('RCTView', {}, under))]),
        );
        const asked = platform === 'ios' && beside.length > 0;
        assert.deepEqual(answers, asked ? expected : under.map(() => undefined), name);
        for (const words of ['Pewter', 'Walnut', 'Report saved', '"content":'])
          assert.equal(wire.includes(words), false, `${name}: ${words}`);
        // Nothing but the codes sets this reply apart from a read that asked nothing.
        assert.deepEqual(unanswered(tree), unanswered(unasked.tree), name);
      }
    }
});

// Intent: the app tries a text again only for an animation around it, not to get past the limit on one read.
test('a fifth long text that no animation reaches gets no answer', async () => {
  const long = Array.from({ length: 5 }, () => text('x'.repeat(4000)));
  const { tree } = await beginOn('ios', 'Report saved', host('RCTView', {}, [flatView(), ...long]));
  assert.equal(tree.hostEvidence.hosts.at(-1).words, undefined);
});

// Intent: comparing joined texts stays inside the time one read has, and a comparison cut short passes nothing.
test('joined texts that the read has no time left to compare get no clear', async () => {
  // The sandbox starts with this process's own Date, so each late clock replaces it rather than changing it.
  const spreadRunsLate = (reads: number) => `const real = Date; let reads = 0;
    Date = { now: () => real.now() + (new Error().stack.includes('at spread') && ++reads > ${reads} ? 1e9 : 0) };`;
  const page = () =>
    host('RCTView', {}, [
      flatView(),
      wrap({ entering: {} }, host('RCTView', {}, [text('Pewter')])),
    ]);
  for (const [before, expected] of [
    ['', 'clear'],
    // One text holds letters and the words have ten places to split, so the first scan reads the clock ten times. The
    // eleventh reading is the last scan's, and neither scan alone reads it that often.
    [spreadRunsLate(10), undefined],
  ] as const) {
    const { tree } = await capture(before, 'ios', 'Report saved', [page()]);
    assert.equal(tree.hostEvidence.hosts.at(-1).words, expected);
  }
});

const codes = async (absent: string, ...under: Fiber[]) => {
  const { tree } = await begin(absent, host('RCTView', {}, [hidden(...under)]));
  assert.ok(validateReactHostEvidence(tree.hostEvidence)?.complete);
  return tree.hostEvidence.hosts.slice(2).map((h: Props) => h.words);
};

test('a hidden label answers by its words, not by existing', async () => {
  const image = () => host('RCTImageView', { accessibilityLabel: 'Quick add' });
  assert.deepEqual(await codes('Report saved', image()), ['clear']);
  assert.deepEqual(await codes('Quick', image()), ['match']);
  assert.deepEqual(await codes('Quick', host('RCTView', { 'aria-label': 'Quick add' })), ['match']);
});

test('words with special characters are compared as written', async () => {
  for (const words of ['Total (3)', '$5.00', 'a"b\\c', '[x]{2}|^y*+?']) {
    const label = host('RCTView', { accessibilityLabel: `Now ${words} left` });
    assert.deepEqual(await codes(words, label), ['match'], words);
    const tab = host('RNSTabsScreenIOS', { title: 'Home', tabBarItemTestID: words });
    assert.deepEqual(await codes(words, tab), ['match'], words);
    const shout = text(`now ${words}`.toLowerCase(), { style: { textTransform: 'uppercase' } });
    assert.deepEqual(await codes(`NOW ${words}`.toUpperCase(), shout), ['unread'], words);
  }
  const near = host('RCTView', { accessibilityLabel: '5x00' });
  assert.deepEqual(await codes('5.00', near), ['clear']);
});

test('a long hidden label is compared within the time one read has', async () => {
  const label = host('RCTView', { accessibilityLabel: 'A'.repeat(200_000) });
  assert.deepEqual(await codes('a', label), ['clear']);
});

test('hidden text under an animated view answers by its words, whatever its style', async () => {
  const tab = () =>
    wrap({ animatedProps: undefined, entering: {} }, text('Home', { style: { fontSize: 12 } }));
  const kinds = (await begin(undefined, hidden(tab()))).tree.hostEvidence.typography.nodes.map(
    (n: any) => n.text.kind,
  );
  assert.deepEqual(kinds, ['none', 'unsupported'], 'an ordinary read leaves this text out');
  assert.deepEqual(await codes('Report saved', tab()), ['clear']);
  assert.deepEqual(await codes('Hom', tab()), ['match']);
});

test('text whose style may change its letters stays unread when only the letter case differs', async () => {
  const shout = (words: string) => text(words, { style: { textTransform: 'uppercase' } });
  assert.deepEqual(await codes('REPORT SAVED', shout('Report saved')), ['unread']);
  assert.deepEqual(await codes('STRASSE', shout('Straße')), ['unread']);
  assert.deepEqual(await codes('T\u0130TLE', shout('title')), ['unread']);
  assert.deepEqual(
    await codes('\u039f\u0394\u039f\u03a3', shout('\u03bf\u03b4\u03cc\u03c3\u03b1')),
    ['unread'],
  );
  assert.deepEqual(await codes('REPORT SAVED', shout('Home')), ['clear']);
});

test('what cannot be read stays unread', async () => {
  assert.deepEqual(
    await codes('Report saved', host('RCTView', { accessibilityLabelledBy: ['title', 'hint'] })),
    ['unread'],
  );
  assert.deepEqual(
    await codes('Report saved', host('RCTView', { accessibilityLabelledBy: 'title' })),
    ['unread'],
  );
  assert.deepEqual(
    await codes(
      'Report saved',
      wrap({ animatedProps: { value: 1 } }, host('RCTView', { accessibilityLabel: 'Quick add' })),
    ),
    ['unread'],
  );
  assert.deepEqual(await codes('Report saved', text('Total ', {}, host('RCTView'))), [
    'unread',
    'clear',
  ]);
});

const LABEL = { accessibilityLabel: 'Range' };
// One read of a pushed screen: does the check for `words` settle beside these hidden views?
const verdict = async (words: string, ...under: Fiber[]) => {
  const { tree } = await begin(words, host('RCTView', {}, [hidden(...under)]));
  const evidence = validateReactHostEvidence(tree.hostEvidence)!;
  evidence.wordsOf = words;
  const front = element('@note', 'New note', {
    testID: 'note-screen',
    visibilityEvidence: 'visible',
  });
  const screen = {
    front: 'app',
    elements: [front],
    visibleText: ['New note'],
    coverage: { native: 'complete', react: 'complete' },
    reactHostEvidence: evidence,
  };
  const read = absenceEvidence(screen as never, words, {
    kind: 'wait',
    quoted: 'note-screen',
  } as never);
  return read.verdict === 'unsure' ? read.cause : read.verdict;
};
const labelled = () => host('RCTView', LABEL);

test('a run outside any text stays unread', async () => {
  const loose = host('RCTVirtualText', {}, [raw('loose')]);
  assert.equal(await verdict('Report saved', loose), 'hidden-unread');
});

test('words a hidden view carries outside its text and label count', async () => {
  for (const [type, props] of [
    ['RCTSinglelineTextInputView', { text: '', value: '', placeholder: 'Your name' }],
    ['RCTView', { ...LABEL, accessibilityValue: { text: 'Your name' } }],
    ['RNSScreenStackHeaderConfig', { title: 'Your name' }],
    ['RNSScreenStackHeaderConfig', { backTitle: 'Your name' }],
  ] as const)
    assert.equal(await verdict('name', labelled(), host(type, props)), 'mounted', type);
  assert.equal(
    await verdict('50', host('RCTView', { ...LABEL, accessibilityValue: { now: 50 } })),
    'hidden-unread',
  );
});

test('a hidden field settles only when React holds it empty, and its typed value never decides or leaves', async () => {
  for (const type of ['RCTSinglelineTextInputView', 'AndroidTextInput']) {
    const field = (props: Props) => host(type, props);
    assert.equal(await verdict('Anton', field({ text: '', value: '' })), 'absent');
    for (const props of [
      { text: 'Anton', value: 'Anton' },
      { text: 'Other', value: 'Other' },
      { text: '' },
      {},
    ])
      assert.equal(await verdict('Anton', field(props)), 'hidden-unread', JSON.stringify(props));
    assert.equal(
      await verdict(
        'Anton',
        labelled(),
        wrap({ animatedProps: {} }, host(type, { text: '', value: '' })),
      ),
      'hidden-unread',
    );
  }
});

test('text typed into a hidden field and held as nested text never answers', async () => {
  for (const type of [
    'RCTSinglelineTextInputView',
    'RCTMultilineTextInputView',
    'AndroidTextInput',
  ])
    for (const props of [{}, { secureTextEntry: true }, { text: '', value: '' }]) {
      const field = () => host(type, props, [host('RCTVirtualText', {}, [raw('Zebra 7')])]);
      const asked = await codes('Zebra', field());
      assert.deepEqual(asked, await codes('Nowhere', field()), type);
      assert.equal(asked.includes('match'), false, type);
      assert.equal(await verdict('Zebra', field()), 'hidden-unread', type);
      const inText = await codes('Zebra', host('RCTText', {}, [raw('Name '), field()]));
      assert.equal(inText.includes('match'), false, type);
    }
});

test('a hidden view that may show other words stays unread, alone or beside a labelled view', async () => {
  const custom = [
    'RNCWebView',
    'RNCSegmentedControl',
    'RCTSelectableText',
    'RNSVGTSpan',
    'AcmeChart',
  ];
  for (const type of custom)
    for (const beside of [[], [labelled()]])
      assert.equal(await verdict('Weekly', ...beside, host(type)), 'hidden-unread', type);
  // Header buttons a native stack draws itself.
  for (const key of ['headerLeftBarButtonItems', 'headerRightBarButtonItems']) {
    const header = (items: unknown) => host('RNSScreenStackHeaderConfig', { [key]: items });
    assert.equal(await verdict('Weekly', header([{ title: 'Weekly' }])), 'hidden-unread', key);
    assert.equal(await verdict('Weekly', header([])), 'absent', key);
  }
});

test('a hidden view of a kind that shows no words settles, alone or beside a labelled view', async () => {
  const wordless = [
    'RCTImageView',
    'RCTActivityIndicatorView',
    'AndroidSwipeRefreshLayout',
    'AndroidHorizontalScrollView',
    'RNSScreenStackHeaderSubview',
    'RNSVGCircle',
    'ViewManagerAdapter_ExpoImage',
    'ViewManagerAdapter_ExpoImage_com.example.app',
    'ViewManagerAdapter_ExpoLinearGradient',
  ];
  for (const type of wordless)
    for (const beside of [[], [labelled()]])
      assert.equal(await verdict('Weekly', ...beside, host(type)), 'absent', type);
  // Pull-to-refresh can show a title.
  assert.equal(await verdict('Pull', host('RCTRefreshControl', { title: 'Pull down' })), 'mounted');
});

test('native words an animation can set stay unread', async () => {
  assert.deepEqual(await codes('Weekly', wrap({ animatedProps: {} }, text('Home'))), ['unread']);
  assert.deepEqual(await codes('Weekly', wrap({}, wrap({ animatedProps: 'x' }, text('Home')))), [
    'unread',
  ]);
  assert.deepEqual(
    await codes('Weekly', wrap({ accessibilityLabel: { __getValue: () => 'Weekly' } }, labelled())),
    ['unread'],
  );
  const run = host('RCTVirtualText', { 'aria-hidden': true }, [raw('run')]);
  const shown = await begin(
    'Weekly',
    wrap({ animatedProps: {} }, host('RCTText', {}, [raw('Home '), run])),
  );
  assert.deepEqual(
    shown.tree.hostEvidence.hosts.map((h: Props) => h.words),
    [undefined, 'unread'],
  );
});

test('an animated text with many nested runs is compared once', async () => {
  const runs = Array.from({ length: 120 }, (_, i) => host('RCTVirtualText', {}, [raw(`w${i} `)]));
  const seen = await codes('Report saved', wrap({ entering: {} }, host('RCTText', {}, runs)));
  assert.deepEqual([seen.length, new Set(seen)], [121, new Set(['clear'])]);
});

test('a long screen leaves hidden animated text readable', async () => {
  // Together these texts use up the characters one read may hold for styled text.
  const long = Array.from({ length: 5 }, () => text('x'.repeat(4000)));
  const { tree } = await begin(
    'Report saved',
    host('RCTView', {}, [...long, hidden(wrap({ entering: {} }, text('y'.repeat(4000))))]),
  );
  const { hosts, typography } = tree.hostEvidence;
  assert.ok(typography.nodes.some((n: any) => n.hostType === 'RCTText' && n.text.kind !== 'block'));
  assert.equal(hosts.at(-1).words, 'clear');
});

test('words split over nested runs are compared as one text', async () => {
  const split = () => text('Report ', {}, host('RCTVirtualText', {}, [raw('saved')]));
  assert.equal(await verdict('Report saved', split()), 'mounted');
  assert.equal(await verdict('Report sent', split()), 'absent');
  // Read without its style, the text is compared in the app.
  assert.deepEqual(await codes('Report saved', wrap({ entering: {} }, split())), [
    'match',
    'clear',
  ]);
});

test('only an absence read answers, only for hidden hosts and unreadable text on a control, and no word is added to the reply', async () => {
  const screen = () =>
    host('RCTView', {}, [
      text('Shown'),
      wrap({ entering: {} }, text('Loose')),
      host('RCTView', { onClick: () => undefined }, [wrap({ entering: {} }, text('Pay rent'))]),
      hidden(
        host('RCTImageView', { accessibilityLabel: 'Balance 4,210 EUR' }),
        text('Private note', { style: { textTransform: 'uppercase' } }),
      ),
    ]);
  const today = await begin(undefined, screen());
  assert.equal(
    today.tree.hostEvidence.hosts.some((h: Props) => 'words' in h),
    false,
  );
  const asked = await begin('Report saved', screen());
  assert.deepEqual(
    asked.tree.hostEvidence.hosts.map((h: Props) => h.words),
    // Breadth-first: the button, the hidden view, 'Loose', then 'Pay rent' and what the hidden view holds.
    [undefined, undefined, undefined, 'clear', undefined, 'clear', 'clear', 'clear'],
  );
  for (const secret of ['Balance', '4,210', 'Private note', 'Report saved'])
    assert.equal(asked.wire.includes(secret), false, secret);
  assert.deepEqual(unanswered(asked.tree), unanswered(today.tree));
});

// Hermes answers "Invalid UTF-8 code point" to a request that holds a raw emoji, and the check then ends unsure.
test('the plan words reach the app as one ASCII string literal, whatever they hold', async () => {
  let seen: string[] = [];
  const evaluate = async (expression: string) => {
    seen.push(expression);
    return { error: 'stop' };
  };
  const client = {
    isConnected: true,
    withPrivateHelperWorld: async (fn: any) => fn(evaluate, 'ctx'),
  };
  for (const words of [
    'a"b\\c`${1}',
    'a\u2028b\u2029c',
    'ändern',
    'Party 🎉',
    '– Pause',
    'don’t',
    '保存',
    'ändern 🎉 – don’t',
  ]) {
    seen = [];
    await captureQaReact(client as never, true, words).catch(() => {});
    const call = seen.find((s) => s.includes('beginQaCapture'))!;
    assert.ok(call, 'the capture starts');
    assert.equal(/[\u0080-\uffff]/.test(call), false, words);
    assert.equal(
      new Function('__QAREN', `return ${call.replace('globalThis.', '')}`)({
        beginQaCapture: (_: boolean, asked: { words: string }) => asked.words,
      }),
      words,
    );
    const label = host('RCTView', { accessibilityLabel: `Now ${words} left` });
    assert.deepEqual(await codes(words, label), ['match'], words);
    assert.deepEqual(await codes(words, labelled()), ['clear'], words);
  }
});

test('the real reply decides an absence check, and an answer for other words does not', async () => {
  const under = () =>
    hidden(
      host('RCTImageView', { accessibilityLabel: 'Quick add' }),
      wrap({ entering: {} }, text('Home')),
    );
  const read = async (asked: string, checked = asked, root = host('RCTView', {}, [under()])) => {
    const evidence = validateReactHostEvidence(
      (await beginOn('ios', asked, root)).tree.hostEvidence,
    )!;
    evidence.wordsOf = asked;
    const welcome = element('@note', 'New note', {
      testID: 'note-screen',
      visibilityEvidence: 'visible',
    });
    const screen = {
      front: 'app',
      elements: [welcome],
      visibleText: ['New note'],
      coverage: { native: 'complete', react: 'complete' },
      reactHostEvidence: evidence,
    };
    const anchor = { kind: 'wait', quoted: 'note-screen' } as never;
    return absenceEvidence(screen as never, checked, anchor, 'required', 'ios');
  };
  assert.deepEqual(await read('Report saved'), { verdict: 'absent' });
  assert.deepEqual(await read('Quick'), { verdict: 'unsure', cause: 'mounted' });
  assert.deepEqual(await read('Report saved', 'Try premium'), {
    verdict: 'unsure',
    cause: 'react',
  });
  // With nothing hidden too, a field's answer for other words settles nothing.
  const field = host('RCTSinglelineTextInputView', {
    placeholder: 'Card declined',
    text: '',
    value: '',
  });
  const group = host('RCTView', { accessible: true }, [field]);
  assert.deepEqual(await read('Report saved', 'Card declined', group), {
    verdict: 'unsure',
    cause: 'react',
  });
});

const front = element('@note', 'New note', {
  testID: 'note-screen',
  visibilityEvidence: 'visible',
});
const decide = (evidence: unknown, words: string) =>
  absenceEvidence(
    {
      front: 'app',
      elements: [front],
      visibleText: ['New note'],
      coverage: { native: 'complete', react: 'complete' },
      reactHostEvidence: validateReactHostEvidence(evidence, words),
    } as never,
    words,
    { kind: 'wait', quoted: 'note-screen' } as never,
  );

test('the app may answer only the three codes, and an answer for a shown plain text decides nothing', async () => {
  const { tree } = await begin(
    'Report saved',
    host('RCTView', {}, [text('Shown'), hidden(labelled())]),
  );
  const answer = (index: number, words: unknown) => {
    const evidence = structuredClone(tree.hostEvidence);
    evidence.hosts[index].words = words;
    return evidence;
  };
  assert.deepEqual(
    tree.hostEvidence.hosts.map((h: Props) => h.hidden),
    [undefined, undefined, true, true],
  );
  for (const words of ['Report saved', '', null, true])
    assert.equal(validateReactHostEvidence(answer(3, words)), undefined, String(words));
  assert.deepEqual(decide(answer(3, 'match'), 'Report saved'), {
    verdict: 'unsure',
    cause: 'mounted',
  });
  for (const words of ['match', 'unread'])
    assert.deepEqual(decide(answer(1, words), 'Report saved'), { verdict: 'absent' }, words);
});

test('saved reads of pushed screens, taken before the app compared words, stay unsure', () => {
  const root = fileURLToPath(new URL('../../fixtures/', import.meta.url));
  const reads = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.json'))
    .flatMap((file) => {
      const saved = JSON.parse(readFileSync(root + file, 'utf8'));
      const evidence = saved.joinArgs?.reactHostEvidence ?? saved.reactHostEvidence;
      return evidence?.typography && evidence.hosts.some((h: Props) => h.hidden)
        ? [{ file, evidence }]
        : [];
    });
  assert.ok(reads.length >= 14, `${reads.length} saved reads with hidden views`);
  for (const { file, evidence } of reads)
    assert.deepEqual(decide(evidence, 'Report saved'), { verdict: 'unsure', cause: 'react' }, file);
});
