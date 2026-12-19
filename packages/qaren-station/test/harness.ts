import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Job } from '../src/domain.ts';
import type { State } from '../src/store.ts';
import { change, read, write, type Behavior, type FakeWorld } from './fakes/world.ts';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const TOOL = fileURLToPath(new URL('./fakes/tool.ts', import.meta.url));
const PATIENCE_MS = 30_000;

export const head = (letter: string): string => letter.repeat(40);

// A Mac with a station on it: the real station process, with scripted tools on its PATH.
export class Mac {
  readonly root: string;
  readonly config: string;
  #station: ChildProcess | null = null;
  output = '';

  constructor(t: TestContext, overrides: Record<string, unknown> = {}) {
    this.root = mkdtempSync(join(tmpdir(), 'qaren-station-'));
    t.after(async () => {
      await this.kill();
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

  start(): void {
    const station = spawn(process.execPath, [MAIN, 'run', '--config', this.config], {
      env: {
        ...process.env,
        PATH: `${join(this.root, 'bin')}:${process.env.PATH}`,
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

  // Kills the station together with the `qaren` it started. Frozen first, so that neither can
  // react to the other's death.
  async killBoth(): Promise<void> {
    const station = this.#station!;
    station.kill('SIGSTOP');
    for (const pid of await childrenOf(station.pid!)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (error) {
        // A short helper such as ps can end between the listing and the kill.
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    await this.kill();
  }

  label(number: number, commit: string, createdAt = new Date().toISOString()): void {
    change(this.root, ({ pullRequests }) => {
      let pr = pullRequests.find((p) => p.number === number);
      if (!pr) {
        pr = { number, head: commit, open: true, label: true, events: [], comments: [] };
        pullRequests.push(pr);
      }
      pr.head = commit;
      pr.label = true;
      pr.events.push({ id: `LE_${number}_${pr.events.length + 1}`, createdAt });
    });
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

  state(): State | null {
    const path = join(this.root, 'state/station.json');
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  }

  jobs(number?: number): Job[] {
    return (this.state()?.jobs ?? []).filter((job) => number === undefined || job.pr === number);
  }

  async until(what: string, met: () => boolean): Promise<void> {
    for (const limit = Date.now() + PATIENCE_MS; !met(); ) {
      if (Date.now() > limit || typeof this.#station?.exitCode === 'number') {
        const seen = JSON.stringify({ state: this.state(), events: this.events() }, null, 1);
        throw new Error(`waited for: ${what}\n${this.output}\n${seen}`);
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
