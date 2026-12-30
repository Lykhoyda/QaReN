import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Job } from '../src/domain.ts';
import type { State } from '../src/store.ts';
import { change, push, read, write, type Behavior, type FakeWorld } from './fakes/world.ts';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const TOOL = fileURLToPath(new URL('./fakes/tool.ts', import.meta.url));
// A busy computer slows the station and what a test waits for alike, so a wait is measured in the
// station's own saves: it saves its state at every look, also after one that failed. The longest
// wait, for ten tries at a busy simulator, takes about 120 saves, in 27 seconds or in 136.
const MOST_SAVES = 300;
// With a poll interval of minutes the station saves only as its job moves on, which was up to
// 9 seconds apart at 15% of one processor.
const STALL_MS = 30_000;

export const head = (letter: string): string => letter.repeat(40);

export async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as { port: number };
  probe.close();
  await once(probe, 'close');
  return port;
}

// A Mac with a station on it: the real station process, with scripted tools on its PATH.
export class Mac {
  readonly root: string;
  readonly config: string;
  #station: ChildProcess | null = null;
  output = '';

  constructor(t: TestContext, overrides: Record<string, unknown> = {}) {
    this.root = mkdtempSync(join(tmpdir(), 'qaren-station-'));
    t.after(async () => {
      await this.#end();
      rmSync(this.root, { recursive: true, force: true });
    });
    for (const folder of ['bin', 'app', 'home', 'state/plans']) {
      mkdirSync(join(this.root, folder), { recursive: true });
    }
    for (const tool of ['gh', 'git', 'qaren', 'xcrun']) {
      const script = `#!/bin/sh\nexec "${process.execPath}" "${TOOL}" ${tool} "$@"\n`;
      writeFileSync(join(this.root, 'bin', tool), script, { mode: 0o755 });
    }
    writeFileSync(
      join(this.root, 'app.yaml'),
      'appId: com.rndevagent.testapp\nloginBlock: test-login\nkeepBlocksLocal: true\n',
    );
    writeFileSync(join(this.root, 'default.md'), '# Default plan\n\n- See "Home"\n');
    // Its own, because the station looks for running uploads among all processes of this Mac.
    const repository = `owner/${basename(this.root)}`;
    write(this.root, {
      repository,
      pullRequests: [],
      behaviors: {},
      publishRefusals: [],
      uploadMs: 0,
      lookMs: 0,
      cleanupMs: 0,
      runs: 0,
    });
    this.config = join(this.root, 'station.json');
    writeFileSync(
      this.config,
      JSON.stringify({
        repository,
        app: join(this.root, 'app'),
        qarenConfig: join(this.root, 'app.yaml'),
        qaren: join(this.root, 'bin/qaren'),
        qarenHome: join(this.root, 'home'),
        device: '00000000-0000-4000-8000-000000000001',
        state: join(this.root, 'state'),
        defaultPlan: join(this.root, 'default.md'),
        pollSeconds: 0.2,
        minimumFreeGiB: 0,
        publishRetrySeconds: [0.05, 0.05, 0.05],
        passEnvironment: ['STATION_TEST_WORLD'],
        ...overrides,
      }),
    );
  }

  configure(changes: Record<string, unknown>): void {
    const config = JSON.parse(readFileSync(this.config, 'utf8'));
    writeFileSync(this.config, JSON.stringify({ ...config, ...changes }));
  }

  start(): void {
    const station = spawn(process.execPath, [MAIN, 'run', '--config', this.config], {
      env: {
        ...process.env,
        // As for a service that launchd starts.
        LANG: undefined,
        LC_ALL: undefined,
        // Nothing else: a tool missing here must not be found among the real ones.
        PATH: join(this.root, 'bin'),
        STATION_TEST_WORLD: this.root,
        UNRELATED_TOKEN: 'private',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    station.stdout.on('data', (text) => (this.output += text));
    station.stderr.on('data', (text) => (this.output += text));
    this.#station = station;
  }

  // SIGKILL, so the station gets no chance to save or clean anything.
  async kill(signal: NodeJS.Signals = 'SIGKILL'): Promise<void> {
    const station = this.#station;
    this.#station = null;
    if (!station || station.exitCode !== null || station.signalCode !== null) return;
    const gone = new Promise((resolve) => station.once('exit', resolve));
    station.kill(signal);
    await gone;
  }

  // Ends the station and every tool below it, and waits for them: one that still writes would
  // meet the removal of its folder.
  async #end(): Promise<void> {
    const station = this.#station;
    if (!station || station.exitCode !== null || station.signalCode !== null) return;
    station.kill('SIGSTOP');
    const tools: number[] = [];
    for (let level = [station.pid!]; level.length > 0; ) {
      level = (await Promise.all(level.map(childrenOf))).flat();
      tools.push(...level);
    }
    for (const pid of tools) signal(pid, 'SIGKILL');
    await this.kill();
    while (tools.some((pid) => signal(pid, 0))) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  // Kills the station together with the `qaren` it started. Frozen first, so that neither can
  // react to the other's death.
  async killBoth(): Promise<void> {
    const station = this.#station!;
    station.kill('SIGSTOP');
    for (const pid of await childrenOf(station.pid!)) signal(pid, 'SIGKILL');
    await this.kill();
  }

  // Someone adds the label to a commit that was pushed a minute before.
  label(number: number, commit: string, createdAt = new Date().toISOString()): void {
    change(this.root, ({ pullRequests }) => {
      let pr = pullRequests.find((p) => p.number === number);
      if (!pr) {
        pr = { number, head: '', open: true, label: true, events: [], pushes: [], comments: [] };
        pullRequests.push(pr);
      }
      if (pr.head !== commit) {
        push(pr, commit, new Date(Date.parse(createdAt) - 60_000).toISOString());
      }
      pr.label = true;
      pr.events.push({ id: `LE_${number}_${pr.events.length + 1}`, createdAt });
    });
  }

  push(number: number, commit: string, at?: string): void {
    change(this.root, ({ pullRequests }) =>
      push(pullRequests.find((pr) => pr.number === number)!, commit, at),
    );
  }

  behave(number: number, ...behaviors: Behavior[]): void {
    this.change((world) => (world.behaviors[number] = behaviors));
  }

  change(edit: (world: FakeWorld) => void): void {
    change(this.root, edit);
  }

  flag(name: string, on = true): void {
    if (on) writeFileSync(join(this.root, name), '');
    else rmSync(join(this.root, name), { force: true });
  }

  pr(number: number) {
    return read(this.root).pullRequests.find((pr) => pr.number === number)!;
  }

  // The first line of each comment the station's account left: which kind, and for which run.
  comments(number: number): string[] {
    return this.pr(number)
      .comments.filter((comment) => comment.viewerDidAuthor)
      .map((comment) => comment.body.split('\n')[0]!);
  }

  events(prefix = ''): string[] {
    const path = join(this.root, 'events.log');
    const lines = existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : [];
    return lines.filter((line) => line.startsWith(prefix));
  }

  // The `run.json` of the run that `qaren` started as its nth.
  record(run: number): string {
    const id = `check-20261219T0000${String(run).padStart(2, '0')}Z`;
    return join(this.root, 'home/runs', id, 'run.json');
  }

  state(): State | null {
    const path = join(this.root, 'state/station.json');
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  }

  jobs(number?: number): Job[] {
    return (this.state()?.jobs ?? []).filter((job) => number === undefined || job.pr === number);
  }

  #savedAt(): number | undefined {
    return statSync(join(this.root, 'state/station.json'), { throwIfNoEntry: false })?.mtimeMs;
  }

  async until(what: string, met: () => boolean): Promise<void> {
    let saved = this.#savedAt();
    let saves = 0;
    let movedAt = Date.now();
    while (!met()) {
      const latest = this.#savedAt();
      if (latest !== saved) {
        saved = latest;
        saves += 1;
        movedAt = Date.now();
      }
      let end = '';
      if (typeof this.#station?.exitCode === 'number') end = 'the station ended';
      else if (saves > MOST_SAVES) end = `the station went on for ${saves} saves without it`;
      else if (Date.now() - movedAt > STALL_MS) {
        end = `the station saved nothing for ${STALL_MS / 1000} seconds`;
      }
      if (end) {
        const seen = JSON.stringify({ state: this.state(), events: this.events() }, null, 1);
        throw new Error(`waited for: ${what}; ${end}\n${this.output}\n${seen}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  untilStage(number: number, stage: Job['stage'], count = 1): Promise<void> {
    return this.until(
      `${count} ${stage} job(s) for #${number}`,
      () => this.jobs(number).filter((job) => job.stage === stage).length >= count,
    );
  }

  untilEvent(line: string, count = 1): Promise<void> {
    return this.until(line, () => this.events(line).length >= count);
  }

  // Several more polls change nothing: the proof that something did not happen.
  async settled(): Promise<void> {
    const seen = new Set<string | null | undefined>();
    await this.until('five more polls', () => seen.add(this.state()?.lastPollAt).size > 5);
  }
}

// False when the process is gone: a short helper such as ps can end between listing and signal.
function signal(pid: number, name: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(pid, name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

async function childrenOf(pid: number): Promise<number[]> {
  const ps = spawn('/bin/ps', ['-axo', 'pid=,ppid='], { stdio: ['ignore', 'pipe', 'ignore'] });
  let text = '';
  ps.stdout.on('data', (part) => (text += part));
  await new Promise((resolve) => ps.on('close', resolve));
  return text
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([, parent]) => Number(parent) === pid)
    .map(([child]) => Number(child));
}
