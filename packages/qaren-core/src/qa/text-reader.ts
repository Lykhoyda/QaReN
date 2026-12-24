import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cancellationSignal, execFile, sleep } from '../domain/cancellation.js';

const HELPER = 'darwin-text-reader';
const READ_MS = 5_000;
const WARM_MS = 120_000;
const READY_WAIT_MS = 60_000;
const WARM_STARTS = 3;
const RESTART_PAUSE_MS = 500;
// codesign answers in about 10 ms on a quiet Mac and took 475 ms on a busy one. The limit also counts time this process
// was busy itself, and execFile then drops an answer that had already arrived.
const SIGNATURE_MS = 10_000;
const MAX_OUTPUT = 256 * 1024;
const SYSTEM_ENV = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
const WARM_CROP = { width: 96, height: 48, rgb: new Uint8Array(96 * 48 * 3) };

// Pin the entire manifest, not just its claim about the executable. CI owns both byte strings.
const NATIVE_PAIR = {
  binary: {
    size: 138_928,
    sha256: '7421386a71f5d658b70c49626301e8797fa84e58bb787d94d86e1c01a23e9171',
  },
  manifest: {
    size: 377,
    sha256: '36f51b641f7422ea92afd64ece49f752825781203906ac1fb344a2fa036e7e91',
  },
  cdhashes: [
    '01c8a636fc7fa5b2be3bf7b522f4019616bc4c3c',
    '1da82f06baa30d2402972165e69879266ee4fee1',
  ],
};

export interface ReadLine {
  text: string;
  confidence: number;
  box: { x: number; y: number; width: number; height: number };
}

export interface PixelCrop {
  width: number;
  height: number;
  rgb: Uint8Array;
}

export interface TextReader {
  state(): 'ready' | 'warming' | 'not-ready' | 'unavailable';
  ready(waitMs: number): Promise<boolean>;
  read(crop: PixelCrop): Promise<ReadLine[] | 'timeout' | 'failed'>;
  stop(): void;
}

type FailedStep =
  | 'signature check unanswered'
  | 'signature check refused'
  | 'another program'
  | 'input refused';

type HelperResult =
  | { status: 'ok'; stdout: string }
  | { status: 'timeout' }
  | { status: 'failed'; code?: number; step?: FailedStep };

export type RunHelper = (input: {
  path: string;
  args: string[];
  input?: Uint8Array;
  timeout: number;
  signal: AbortSignal;
}) => Promise<HelperResult>;

function helperPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const bundled = join(here, 'native', HELPER);
  return lstatSync(bundled, { throwIfNoEntry: false })
    ? bundled
    : join(here, '..', 'native', HELPER);
}

function sameFile(a: Stats, b: Stats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.uid === b.uid &&
    a.mode === b.mode &&
    a.size === b.size &&
    a.nlink === b.nlink &&
    a.ctimeMs === b.ctimeMs
  );
}

function trustedOwner(uid: number): boolean {
  return uid === 0 || uid === process.getuid?.();
}

function trustedDirectory(path: string): boolean {
  const parent = dirname(path);
  if (parent !== path && !trustedDirectory(parent)) return false;
  const info = lstatSync(path);
  // In a sticky scratch root, other users cannot replace the trusted child entry.
  return (
    info.isDirectory() &&
    trustedOwner(info.uid) &&
    ((info.mode & 0o022) === 0 || (info.mode & 0o1000) !== 0)
  );
}

function verifyFile(
  path: string,
  pin: { size: number; sha256: string },
  executable: boolean,
): boolean {
  if (realpathSync(path) !== path) return false;
  const before = lstatSync(path);
  if (
    !before.isFile() ||
    before.nlink !== 1 ||
    before.size !== pin.size ||
    !trustedOwner(before.uid) ||
    (before.mode & 0o7022) !== 0 ||
    (executable && (before.mode & 0o111) === 0)
  )
    return false;

  const descriptor = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!sameFile(before, fstatSync(descriptor))) return false;
    const bytes = Buffer.alloc(pin.size);
    for (let offset = 0; offset < bytes.length; ) {
      const count = readSync(descriptor, bytes, offset, bytes.length - offset, offset);
      if (count === 0) return false;
      offset += count;
    }
    return (
      sameFile(before, lstatSync(path)) &&
      createHash('sha256').update(bytes).digest('hex') === pin.sha256
    );
  } finally {
    closeSync(descriptor);
  }
}

function verified(path: string): boolean {
  try {
    return (
      trustedDirectory(dirname(path)) &&
      verifyFile(`${path}.json`, NATIVE_PAIR.manifest, false) &&
      verifyFile(path, NATIVE_PAIR.binary, true)
    );
  } catch {
    return false;
  }
}

// Undefined when the running child is the expected program, else why that is not proven.
async function unverifiedChild(
  pid: number,
  expected: readonly string[],
  signal: AbortSignal,
): Promise<FailedStep | undefined> {
  function ask(flags: string[]): Promise<{ answer: string } | FailedStep> {
    if (signal.aborted) return Promise.resolve('signature check unanswered');
    return new Promise((resolve) => {
      execFile(
        '/usr/bin/codesign',
        [...flags, `+${pid}`],
        {
          encoding: 'utf8',
          env: SYSTEM_ENV,
          killSignal: 'SIGKILL',
          maxBuffer: 8 * 1024,
          timeout: SIGNATURE_MS,
          signal,
        },
        (error, _stdout, stderr) =>
          resolve(
            !error
              ? { answer: stderr }
              : typeof error.code === 'number'
                ? 'signature check refused'
                : 'signature check unanswered',
          ),
      );
    });
  }
  const valid = await ask(['--verify', '--strict']);
  if (typeof valid === 'string') return valid;
  const identity = await ask(['--display', '--verbose=4']);
  if (typeof identity === 'string') return identity;
  const hashes = Array.from(
    identity.answer.matchAll(/^CDHash=([0-9a-f]{40})$/gm),
    (match) => match[1],
  );
  if (!hashes.length) return 'signature check unanswered';
  return hashes.length === 1 && expected.includes(hashes[0]) ? undefined : 'another program';
}

export function createRunHelper(expected: readonly string[]): RunHelper {
  return ({ path, args, input, timeout, signal: parent }) =>
    new Promise((resolve) => {
      const deadline = performance.now() + timeout;
      const checking = new AbortController();
      const signal = cancellationSignal(AbortSignal.any([parent, checking.signal]));
      let inputFailed = false;
      let deadlineReached = false;
      let bound = false;
      let unverified: FailedStep | undefined;
      const child = execFile(
        path,
        args,
        {
          encoding: 'utf8',
          env: SYSTEM_ENV,
          killSignal: 'SIGKILL',
          maxBuffer: MAX_OUTPUT,
          timeout,
          signal,
        },
        (error, stdout) => {
          checking.abort();
          if (
            deadlineReached ||
            (error?.code === null && error.killed && error.signal === 'SIGKILL')
          )
            resolve({ status: 'timeout' });
          else if (bound && !error && !inputFailed) resolve({ status: 'ok', stdout });
          else
            resolve({
              status: 'failed',
              code: bound && typeof error?.code === 'number' ? error.code : undefined,
              step: bound && inputFailed ? 'input refused' : unverified,
            });
        },
      );
      const stdin = child.stdin;
      stdin?.on('error', () => {
        inputFailed = true;
      });
      const send = async () => {
        if (!stdin || child.pid === undefined || !signal) return;
        // The helper blocks on stdin. Check the running code, not another lookup of the pathname.
        const failure = await unverifiedChild(child.pid, expected, signal);
        if (signal.aborted) return;
        unverified = failure;
        deadlineReached = performance.now() >= deadline;
        if (unverified || deadlineReached) return;
        bound = true;
        stdin.end(input);
      };
      void send()
        .catch(() => {
          inputFailed = true;
        })
        .finally(() => {
          if (bound && !inputFailed) return;
          stdin?.destroy();
          checking.abort();
        });
    });
}

const runHelper = createRunHelper(NATIVE_PAIR.cdhashes);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalized(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

function parseLines(stdout: string): ReadLine[] | undefined {
  if (Buffer.byteLength(stdout) > MAX_OUTPUT) return undefined;
  const response: unknown = JSON.parse(stdout);
  if (
    !isRecord(response) ||
    Object.keys(response).length !== 3 ||
    response.version !== 1 ||
    typeof response.revision !== 'number' ||
    !Number.isSafeInteger(response.revision) ||
    response.revision < 1 ||
    !Array.isArray(response.lines)
  )
    return undefined;

  const lines: ReadLine[] = [];
  for (const line of response.lines) {
    if (
      !isRecord(line) ||
      Object.keys(line).length !== 3 ||
      typeof line.text !== 'string' ||
      !normalized(line.confidence) ||
      !Array.isArray(line.box) ||
      line.box.length !== 4
    )
      return undefined;
    const sides: unknown[] = line.box;
    if (!sides.every((side) => typeof side === 'number')) return undefined;
    const [x, y, width, height] = sides;
    // Vision reads only the crop, but the box it puts round a line can reach past it: by 17 px at the largest text
    // size, by round-off at the top. Keep the part inside; a box mostly outside cannot be a line of this crop.
    const left = Math.max(0, x);
    const top = Math.max(0, y);
    const insideWidth = width - (left - x) - Math.max(0, x + width - 1);
    const insideHeight = height - (top - y) - Math.max(0, y + height - 1);
    if (!(insideWidth > width / 2 && insideHeight > height / 2)) return undefined;
    lines.push({
      text: line.text,
      confidence: line.confidence,
      box: { x: left, y: top, width: insideWidth, height: insideHeight },
    });
  }
  return lines;
}

function validCrop({ width, height, rgb }: PixelCrop): boolean {
  return (
    Number.isInteger(width) &&
    width > 0 &&
    width <= 8192 &&
    Number.isInteger(height) &&
    height > 0 &&
    height <= 8192 &&
    rgb.byteLength === width * height * 3
  );
}

export function createTextReader({
  path,
  run = runHelper,
  now = () => performance.now(),
  log = () => {},
}: {
  path?: string;
  run?: RunHelper;
  now?: () => number;
  log?: (line: string) => void;
} = {}): TextReader {
  const owner = new AbortController();
  let state: ReturnType<TextReader['state']> = 'unavailable';
  let timeouts = 0;

  function stop(): void {
    state = 'unavailable';
    owner.abort();
  }

  function failed(result: Exclude<HelperResult, { status: 'ok' }>): 'timeout' | 'failed' {
    if (result.status === 'timeout') {
      log('drawn-text reader timeout');
      return 'timeout';
    }
    const code = result.code;
    log(
      Number.isInteger(code) && code !== undefined && code >= 0 && code <= 255
        ? `drawn-text reader exit ${code}`
        : result.step
          ? `drawn-text reader failed: ${result.step}`
          : 'drawn-text reader failed',
    );
    return 'failed';
  }

  async function invoke(
    args: string[],
    timeout: number,
    input?: Uint8Array,
  ): Promise<HelperResult> {
    try {
      if (path && !owner.signal.aborted)
        return await run({ path, args, input, timeout, signal: owner.signal });
    } catch {
      // A subprocess error may contain its command, stdout and stderr.
    }
    return { status: 'failed' };
  }

  async function warm(): Promise<void> {
    if (process.platform !== 'darwin') return;
    try {
      path ??= helperPath();
    } catch {
      return;
    }
    const started = now();
    let left = WARM_MS;
    for (let start = 1; start <= WARM_STARTS; start++) {
      if (start > 1) {
        await sleep(RESTART_PAUSE_MS, owner.signal).catch(() => {});
        if (owner.signal.aborted) return;
        left = Math.floor(WARM_MS - (now() - started));
        // execFile reads a timeout of 0 as no limit.
        if (left < 1) break;
      }
      if (!verified(path)) return stop();
      state = 'warming';
      // Use the built-in warm-up image through the input gate so warm-up cannot bypass binding.
      const result = await invoke(
        [String(WARM_CROP.width), String(WARM_CROP.height)],
        left,
        WARM_CROP.rgb,
      );
      if (owner.signal.aborted) return;
      if (result.status === 'ok') {
        state = 'ready';
        const ms = Math.max(0, Math.round(now() - started));
        log(`drawn-text reader ready in ${ms} ms${start > 1 ? ` on start ${start}` : ''}`);
        return;
      }
      failed(result);
      if (result.status === 'failed' && result.step === 'another program') break;
    }
    state = 'not-ready';
  }

  const warming = warm();
  return {
    state: () => state,
    async ready(waitMs) {
      if (state !== 'warming') return state === 'ready';
      if (!(waitMs > 0)) return false;
      const signal = owner.signal;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let aborted: (() => void) | undefined;
      try {
        return await Promise.race([
          warming.then(() => state === 'ready'),
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), Math.min(waitMs, READY_WAIT_MS));
            aborted = () => resolve(false);
            signal.addEventListener('abort', aborted, { once: true });
          }),
        ]);
      } finally {
        clearTimeout(timer);
        if (aborted) signal.removeEventListener('abort', aborted);
      }
    },
    async read(crop) {
      if (state !== 'ready' || !path || !validCrop(crop)) return 'failed';
      // Recheck the installed path rather than making an unverified per-call copy.
      if (!verified(path)) {
        stop();
        return failed({ status: 'failed' });
      }
      const result = await invoke([String(crop.width), String(crop.height)], READ_MS, crop.rgb);
      if (owner.signal.aborted) return 'failed';
      if (result.status === 'timeout') {
        if (++timeouts === 2) stop();
        return failed(result);
      }
      timeouts = 0;
      if (result.status === 'failed') return failed(result);
      try {
        const lines = parseLines(result.stdout);
        if (lines) return lines;
      } catch {
        // JSON errors can quote the recognized text.
      }
      return failed({ status: 'failed' });
    },
    stop,
  };
}
