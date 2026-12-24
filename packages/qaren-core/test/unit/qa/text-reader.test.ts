import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import childProcess, { type ChildProcess } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { cropPng } from '../../../dist/qa/tap-pixels.js';
import { createRunHelper, createTextReader, type RunHelper } from '../../../dist/qa/text-reader.js';

const path = join(import.meta.dirname, '..', '..', '..', 'native', 'darwin-text-reader');
const skipWithoutDarwin = process.platform !== 'darwin' && 'Darwin helper admission requires macOS';
const crop = { width: 1, height: 1, rgb: new Uint8Array(3) };
const ok = { status: 'ok', stdout: '' } as const;
const r1 = new URL('../../fixtures/drawn-text/', import.meta.url);
const r1Expected = /^Add your policy n(?:…|\.{3})$/u;

interface R1Response {
  version: 1;
  revision: number;
  lines: [{ text: string; confidence: number; box: [number, number, number, number] }];
}

// R1.1 uses the exact response of the packaged helper on the public Test App crop.
test(
  'admits the captured ellipsis line without moving its measured right edge',
  { skip: skipWithoutDarwin },
  async () => {
    const stdout = readFileSync(new URL('r1-ellipsis.reader.json', r1), 'utf8');
    const response: R1Response = JSON.parse(stdout);
    const [captured] = response.lines;
    const [left, top, width, height] = captured.box;
    const lines = await readResponse(stdout);
    assert.ok(Array.isArray(lines) && lines.length === 1, 'Expected one admitted line');
    const [line] = lines;
    assert.ok(
      r1Expected.test(line.text) && line.text === captured.text,
      'Expected the captured ellipsis line unchanged',
    );
    assert.equal(line.confidence, captured.confidence);
    assert.deepEqual(line.box, { x: 0, y: top, width: left + width, height });
  },
);

// A cut text passed unread because the box round one line reached past the picture, which threw the whole reading
// away. These are the shipped reader's answers for pictures of the Test App on an iPhone 17 Pro simulator.
interface PastTheEdge {
  screen: string;
  lines: R1Response['lines'][0][];
}
const pastTheEdge: PastTheEdge[] = JSON.parse(
  readFileSync(new URL('past-the-edge.json', r1), 'utf8'),
);
for (const { screen, lines: captured } of pastTheEdge)
  test(
    `a line that reaches past the picture is read: ${screen}`,
    { skip: skipWithoutDarwin },
    async () => {
      const lines = await readResponse(
        JSON.stringify({ version: 1, revision: 3, lines: captured }),
      );
      assert.ok(Array.isArray(lines), 'Expected a reading');
      assert.deepEqual(
        lines.map(({ text, confidence }) => ({ text, confidence })),
        captured.map(({ text, confidence }) => ({ text, confidence })),
      );
      for (const [index, { box }] of lines.entries()) {
        const [x, y, width, height] = captured[index].box;
        assert.ok(box.x >= 0 && box.y >= 0, 'Expected the box to start inside the picture');
        const near = (actual: number, expected: number) =>
          assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} is not ${expected}`);
        near(box.x + box.width, Math.min(1, x + width));
        near(box.y + box.height, Math.min(1, y + height));
      }
    },
  );

test(
  'keeps the part of a box inside the picture and refuses a box at least half outside it',
  { skip: skipWithoutDarwin },
  async () => {
    const response: R1Response = JSON.parse(
      readFileSync(new URL('r1-ellipsis.reader.json', r1), 'utf8'),
    );
    const {
      box: [, top, width, height],
    } = response.lines[0];
    const readBox = (box: R1Response['lines'][0]['box']) => {
      response.lines[0].box = box;
      return readResponse(JSON.stringify(response));
    };
    for (const [left, expectedWidth] of [
      [-1e-9, width - 1e-9],
      [0, width],
    ] as const) {
      const lines = await readBox([left, top, width, height]);
      assert.ok(Array.isArray(lines) && lines.length === 1, 'Expected one admitted line');
      assert.deepEqual(lines[0].box, { x: 0, y: top, width: expectedWidth, height });
    }
    const inset = { x: 0.125, y: top, width: width / 2, height };
    const insetLines = await readBox([inset.x, inset.y, inset.width, inset.height]);
    assert.ok(Array.isArray(insetLines) && insetLines.length === 1, 'Expected one admitted line');
    assert.deepEqual(insetLines[0].box, inset);
    assert.equal(await readBox([-1e-9, top, 1e-9, height]), 'failed');
    const refused: Record<string, R1Response['lines'][0]['box']> = {
      left: [-0.25, 0.25, 0.5, 0.5],
      above: [0.25, -0.25, 0.5, 0.5],
      right: [0.75, 0.25, 0.5, 0.5],
      below: [0.25, 0.75, 0.5, 0.5],
      'no width': [0.25, 0.25, 0, 0.5],
      'no height': [0.25, 0.25, 0.5, 0],
    };
    for (const [where, box] of Object.entries(refused))
      assert.equal(await readBox(box), 'failed', where);
  },
);

// R1.6 covers both a cold executable and a warmed production adapter on the real crop.
test(
  'the packaged helper reads the public crop on a cold launch',
  { skip: skipWithoutDarwin, timeout: 180_000 },
  async (t) => {
    const { width, height, rgb } = r1Crop();
    const response = await new Promise<R1Response>((resolve, reject) => {
      const child = childProcess.execFile(
        path,
        [String(width), String(height)],
        {
          signal: t.signal,
          killSignal: 'SIGKILL',
          timeout: 180_000,
          maxBuffer: 64 * 1024,
        },
        (error, stdout) => {
          if (error) return reject(new Error('The packaged reader did not exit successfully'));
          try {
            resolve(JSON.parse(stdout));
          } catch {
            reject(new Error('The packaged reader returned an invalid envelope'));
          }
        },
      );
      child.stdin?.on('error', () =>
        reject(new Error('The packaged reader did not accept the crop')),
      );
      child.stdin?.end(rgb);
    });
    assert.equal(response.version, 1);
    assertConfidentR1Line(response.lines);
  },
);

test(
  'the warmed production reader admits the same public crop within its read budget',
  { skip: skipWithoutDarwin },
  async () => {
    const reader = createTextReader({ path });
    await usingReader(reader, async () => {
      assert.equal(await reader.ready(60_000), true);
      const lines = await reader.read(r1Crop());
      assert.ok(
        Array.isArray(lines),
        'Expected the default reader to finish inside its read budget',
      );
      assertConfidentR1Line(lines);
    });
  },
);

function r1Crop() {
  const image = cropPng(
    readFileSync(new URL('r1-ellipsis.png', r1)),
    {
      x: 0,
      y: 0,
      width: 480,
      height: 72,
    },
    1,
  );
  assert.ok(
    image && image.imageWidth === 480 && image.imageHeight === 72,
    'Expected the unchanged Test App crop',
  );
  return image;
}

function assertConfidentR1Line(lines: readonly { text: string; confidence: number }[]) {
  assert.equal(lines.length, 1);
  assert.ok(r1Expected.test(lines[0].text), 'Expected the visible ellipsis line');
  assert.ok(lines[0].confidence >= 0.5, 'Expected a confident line');
}

// R1.2: a valid crop reaches the helper, but repeated timeouts remove it from service.
test(
  'two consecutive bounded reads time out before the reader refuses further work',
  { skip: skipWithoutDarwin },
  async () => {
    const attempts: number[] = [];
    const run: RunHelper = async (input) => {
      if (input.timeout === 120_000) return ok;
      assert.deepEqual(input.args, ['1', '1']);
      assert.equal(input.input, crop.rgb);
      attempts.push(input.timeout);
      return attempts.length === 2 ? { status: 'failed', code: 70 } : { status: 'timeout' };
    };
    const reader = createTextReader({ path, run });
    await usingReader(reader, async () => {
      assert.equal(await reader.ready(60_000), true);
      assert.equal(await reader.read(crop), 'timeout');
      assert.equal(await reader.read(crop), 'failed');
      assert.equal(await reader.read(crop), 'timeout');
      assert.equal(reader.state(), 'ready');
      assert.equal(await reader.read(crop), 'timeout');
      assert.equal(reader.state(), 'unavailable');
      assert.equal(await reader.read(crop), 'failed');
      assert.deepEqual(attempts, [5000, 5000, 5000, 5000]);
    });
  },
);

// R1.2 and R1.3: bad helper results do not leak stdout, stderr, or parser details.
test(
  'invalid envelopes, overflow and exit failure return only fixed diagnostics',
  { skip: skipWithoutDarwin },
  async () => {
    const marker = 'Private text sentinel';
    const responses: Awaited<ReturnType<RunHelper>>[] = [
      { status: 'ok', stdout: `{"${marker}` },
      {
        status: 'ok',
        stdout: JSON.stringify({
          version: 1,
          revision: 3,
          lines: [{ text: marker, confidence: 1, box: [0, 0, 2, 1] }],
        }),
      },
      { status: 'ok', stdout: marker.repeat(20_000) },
      { status: 'failed', code: 70 },
    ];
    const log: string[] = [];
    const reader = createTextReader({
      path,
      now: () => 0,
      log: (line) => log.push(line),
      run: async ({ timeout }) => {
        if (timeout === 120_000) return ok;
        const response = responses.shift();
        if (response) return response;
        throw Object.assign(new Error(marker), { stdout: marker, stderr: marker });
      },
    });
    await usingReader(reader, async () => {
      assert.equal(await reader.ready(60_000), true);
      for (let attempt = 0; attempt < 5; attempt++) assert.equal(await reader.read(crop), 'failed');
      assert.deepEqual(log, [
        'drawn-text reader ready in 0 ms',
        'drawn-text reader failed',
        'drawn-text reader failed',
        'drawn-text reader failed',
        'drawn-text reader exit 70',
        'drawn-text reader failed',
      ]);
    });
  },
);

// R1.4: verification owns admission, even when the subprocess boundary is substituted.
test(
  'an altered helper and a linked helper are refused before launch',
  { skip: skipWithoutDarwin },
  () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'qaren-reader-')));
    try {
      const modified = join(dir, 'modified');
      const link = join(dir, 'linked');
      copyFileSync(path, modified);
      copyFileSync(`${path}.json`, `${modified}.json`);
      writeFileSync(modified, Buffer.from([0]), { flag: 'r+', encoding: 'binary' });
      symlinkSync(path, link);
      copyFileSync(`${path}.json`, `${link}.json`);
      let launches = 0;
      const run: RunHelper = async () => {
        launches++;
        return ok;
      };
      for (const candidate of [modified, link]) {
        const reader = createTextReader({ path: candidate, run });
        try {
          assert.equal(reader.state(), 'unavailable');
        } finally {
          reader.stop();
        }
      }
      assert.equal(launches, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'a writable runtime directory is refused even when both reader files match',
  { skip: skipWithoutDarwin },
  () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'qaren-reader-')));
    try {
      const candidate = join(dir, 'darwin-text-reader');
      copyFileSync(path, candidate);
      copyFileSync(`${path}.json`, `${candidate}.json`);
      chmodSync(dir, 0o777);
      let launches = 0;
      const reader = createTextReader({
        path: candidate,
        run: async () => {
          launches++;
          return ok;
        },
      });
      try {
        assert.equal(reader.state(), 'unavailable');
        assert.equal(launches, 0);
      } finally {
        reader.stop();
      }
    } finally {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

// R1.5: the readiness wait expires independently of warm-up; stop cancels its owner.
test(
  'a 60-second readiness wait leaves the warm-up running until stopped',
  { skip: skipWithoutDarwin },
  async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let signal: AbortSignal | undefined;
    const reader = createTextReader({
      path,
      run: (input) => {
        assert.deepEqual(input.args, ['96', '48']);
        assert.equal(input.input?.byteLength, 96 * 48 * 3);
        assert.equal(input.timeout, 120_000);
        signal = input.signal;
        return new Promise((resolve) =>
          signal?.addEventListener('abort', () => resolve({ status: 'failed' }), { once: true }),
        );
      },
    });
    await usingReader(reader, async () => {
      assert.equal(reader.state(), 'warming');
      let returned = false;
      const waiting = reader.ready(60_000).then((ready) => {
        returned = true;
        return ready;
      });
      t.mock.timers.tick(59_999);
      await Promise.resolve();
      assert.equal(returned, false);
      t.mock.timers.tick(1);
      assert.equal(await waiting, false);
      assert.equal(signal?.aborted, false);
      reader.stop();
      assert.equal(signal?.aborted, true);
      assert.equal(await reader.ready(60_000), false);
    });
  },
);

test(
  'stopping during a real launch closes the helper without sending the warm-up image',
  { skip: skipWithoutDarwin },
  async (t) => {
    const started = observeProcesses(t, (file) => {
      if (file === path) queueMicrotask(() => reader.stop());
    });
    const reader = createTextReader({ path });
    await usingReader(reader, async () => {
      assert.equal(await reader.ready(5_000), false);
      assert.ok(started.some(({ file }) => file === '/usr/bin/codesign'));
      await assertNoBytes(started);
    });
  },
);

test(
  'an incorrect live identity refuses the real helper before writing any pixels',
  { skip: skipWithoutDarwin },
  async (t) => {
    const started = observeProcesses(t);
    const run = createRunHelper(['0000000000000000000000000000000000000000']);
    const result = await run({
      path,
      args: ['1', '1'],
      input: crop.rgb,
      timeout: 5000,
      signal: new AbortController().signal,
    });
    assert.equal(started.filter(({ file }) => file === '/usr/bin/codesign').length, 2);
    await assertNoBytes(started);
    assert.equal(result.status, 'failed');
  },
);

// The start-up check asks codesign two questions about the running helper. One late or lost answer must not leave the
// reader off for the run: every check then keeps its pass, also on a text drawn cut off.
for (const question of ['--verify', '--display'])
  test(
    `the reader starts when codesign answers ${question} late`,
    { skip: skipWithoutDarwin },
    async (t) => {
      onSignatureQuestion(t, (start, [asked, ...rest]) =>
        asked === question
          ? start('/bin/sh', ['-c', 'sleep 1; exec /usr/bin/codesign "$@"', 'sh', asked, ...rest])
          : start('/usr/bin/codesign', [asked, ...rest]),
      );
      await assertStarts([/^drawn-text reader ready in \d+ ms$/]);
    },
  );

test(
  'the reader starts when this process is busy while codesign answers',
  { skip: skipWithoutDarwin },
  async (t) => {
    onSignatureQuestion(t, (start, args) => {
      const child = start('/usr/bin/codesign', args);
      if (args[0] === '--display')
        setImmediate(() => {
          const until = performance.now() + 1_000;
          while (performance.now() < until);
        });
      return child;
    });
    await assertStarts([/^drawn-text reader ready in \d+ ms$/]);
  },
);

test(
  'the reader starts again when codesign dies before it answers',
  { skip: skipWithoutDarwin },
  async (t) => {
    let questions = 0;
    onSignatureQuestion(t, (start, args) =>
      ++questions === 1 ? start('/bin/sh', ['-c', 'kill -9 $$']) : start('/usr/bin/codesign', args),
    );
    await assertStarts([
      /^drawn-text reader failed: signature check unanswered$/,
      /^drawn-text reader ready in \d+ ms on start 2$/,
    ]);
  },
);

test(
  'a reader that never starts is given up after three starts',
  { skip: skipWithoutDarwin },
  async () => {
    const left: number[] = [];
    let time = 0;
    const log: string[] = [];
    const reader = createTextReader({
      path,
      now: () => time,
      log: (line) => log.push(line),
      run: async ({ timeout }) => {
        left.push(timeout);
        time += 10_000.5;
        return { status: 'failed', step: 'signature check unanswered' };
      },
    });
    await usingReader(reader, async () => {
      assert.equal(reader.state(), 'warming');
      assert.equal(await reader.ready(60_000), false);
      assert.equal(reader.state(), 'not-ready');
      assert.deepEqual(left, [120_000, 109_999, 99_999]);
      assert.deepEqual(
        log,
        Array.from({ length: 3 }, () => 'drawn-text reader failed: signature check unanswered'),
      );
      assert.equal(await reader.read(crop), 'failed');
      assert.equal(left.length, 3);
    });
  },
);

test(
  'the reader is not started again once its start-up time is used up',
  { skip: skipWithoutDarwin },
  async () => {
    let time = 0;
    let launches = 0;
    const reader = createTextReader({
      path,
      now: () => time,
      run: async ({ timeout }) => {
        launches++;
        time += timeout;
        return { status: 'timeout' };
      },
    });
    await usingReader(reader, async () => {
      assert.equal(await reader.ready(60_000), false);
      assert.equal(reader.state(), 'not-ready');
      assert.equal(launches, 1);
    });
  },
);

test('a stopped reader is not started again', { skip: skipWithoutDarwin }, async () => {
  let launches = 0;
  const reader = createTextReader({
    path,
    run: async () => {
      launches++;
      setImmediate(() => reader.stop());
      return { status: 'failed' };
    },
  });
  await usingReader(reader, async () => {
    assert.equal(await reader.ready(60_000), false);
    // Longer than the pause before the next start.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(launches, 1);
    assert.equal(reader.state(), 'unavailable');
  });
});

test(
  'a program with another identity gets no pixels and no second start',
  { skip: skipWithoutDarwin },
  async (t) => {
    const started = observeProcesses(t);
    const log: string[] = [];
    const reader = createTextReader({
      path,
      run: createRunHelper(['0000000000000000000000000000000000000000']),
      log: (line) => log.push(line),
    });
    await usingReader(reader, async () => {
      assert.equal(await reader.ready(60_000), false);
      assert.equal(reader.state(), 'not-ready');
      await assertNoBytes(started);
      assert.deepEqual(log, ['drawn-text reader failed: another program']);
    });
  },
);

async function assertStarts(expected: RegExp[]) {
  const log: string[] = [];
  const reader = createTextReader({ path, log: (line) => log.push(line) });
  await usingReader(reader, async () => {
    assert.equal(await reader.ready(60_000), true, log.join('\n'));
    assert.equal(log.length, expected.length, log.join('\n'));
    for (const [index, line] of log.entries()) assert.match(line, expected[index]);
  });
}

type Start = (file: string, args: string[]) => ChildProcess;

function onSignatureQuestion(
  t: TestContext,
  answer: (start: Start, args: string[]) => ChildProcess,
) {
  const original = childProcess.execFile;
  const spy = t.mock.method(childProcess, 'execFile', (...args: unknown[]) => {
    const [file, question, ...rest] = args;
    if (file !== '/usr/bin/codesign') return Reflect.apply(original, undefined, args);
    return answer(
      (program, programArgs) => Reflect.apply(original, undefined, [program, programArgs, ...rest]),
      question as string[],
    );
  });
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
  });
}

function observeProcesses(t: TestContext, onStart: (file: unknown) => void = () => {}) {
  const original = childProcess.execFile;
  const started: { file: unknown; child: ChildProcess; closed: Promise<unknown> }[] = [];
  const spy = t.mock.method(childProcess, 'execFile', (...args: unknown[]) => {
    const child: ChildProcess = Reflect.apply(original, undefined, args);
    started.push({
      file: args[0],
      child,
      closed: new Promise((resolve) => child.once('close', resolve)),
    });
    onStart(args[0]);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
  });
  return started;
}

async function assertNoBytes(started: ReturnType<typeof observeProcesses>) {
  const helpers = started.filter(({ file }) => file === path);
  assert.equal(helpers.length, 1);
  await Promise.all(started.map(({ closed }) => closed));
  const stdin = helpers[0].child.stdin;
  assert.ok(stdin instanceof Socket);
  assert.equal(stdin.bytesWritten, 0);
}

async function readResponse(stdout: string) {
  const reader = createTextReader({ path, run: async () => ({ status: 'ok', stdout }) });
  return usingReader(reader, async () => {
    assert.equal(await reader.ready(60_000), true);
    return reader.read(crop);
  });
}

async function usingReader<T>(
  reader: ReturnType<typeof createTextReader>,
  check: () => Promise<T>,
) {
  try {
    return await check();
  } finally {
    reader.stop();
  }
}
