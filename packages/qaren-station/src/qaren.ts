import type { ChildProcess } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, statSync, type Stats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isSimulatorId, type Config } from './config.ts';
import { run, runToFiles } from './processes.ts';

export interface Receipt {
  run_id: string;
  result: string;
  failure?: { code: string; phase: string };
  // Of a publish: the report's address, and `removed`, `absent` or `retained-head-changed`.
  // Of a status: whether a run that got as far as its walk still has its simulator.
  outcomes?: { comment?: string; label?: string; device_lease_held?: string };
}

// What the station reads from the CLI's run folder. The CLI writes it; the station never does.
interface RunRecord {
  run_id: string;
  prepare?: { command: string };
  resources?: {
    ios_simulator?: { udid: string };
    lease?: { lock_dir: string; holder: string };
  };
  terminal?: { verdict: string; cancelled: boolean };
  history?: { note: string }[];
}

// Who has the simulator now, in the CLI's lease folder.
interface LeaseHolder {
  run_id: string;
  holder: string;
}

export interface RunFacts {
  // `qaren publish` has something to report.
  walked: boolean;
  appStarted: boolean;
  verdict: string | null;
}

export class Qaren {
  readonly #config: Config;
  readonly #environment: () => Promise<NodeJS.ProcessEnv>;

  constructor(config: Config, environment: () => Promise<NodeJS.ProcessEnv>) {
    this.#config = config;
    this.#environment = async () => {
      const env = await environment();
      // The CLI's own check compares the `qaren` on PATH with the one that runs.
      return {
        ...env,
        PATH: `${dirname(config.qaren)}:${env.PATH}`,
        QAREN_HOME: config.qarenHome,
        ...(config.machine === null ? {} : { QAREN_MACHINE_NAME: config.machine }),
      };
    };
  }

  async pr(pr: number, commit: string, folder: string, onSpawn: (child: ChildProcess) => void) {
    const { app, qarenConfig, device } = this.#config;
    return this.#long(
      [
        'pr',
        String(pr),
        // Looked up again by the CLI: a push since the station's own look must not be run.
        '--commit',
        commit,
        '--plan-file',
        join(folder, 'plan.md'),
        '--config',
        qarenConfig,
        '--device',
        device,
        // App data that the previous pull request's run left must not decide this one's verdict.
        '--fresh-install',
        '--boot-device',
        '--json',
      ],
      app,
      folder,
      'pr',
      onSpawn,
    );
  }

  async publish(runId: string, folder: string, onSpawn: (child: ChildProcess) => void) {
    const args = ['publish', runId, '--json'];
    return this.#long(args, this.#config.app, folder, 'publish', onSpawn);
  }

  receipt(folder: string, verb: 'pr' | 'publish'): Receipt | null {
    return parseOrNull<Receipt>(readOrNull(join(folder, `${verb}.json`)));
  }

  // Why the Mac cannot start a run now, or null.
  async doctor(): Promise<string | null> {
    const { qaren, app, qarenConfig, device } = this.#config;
    const answer = await run(
      qaren,
      ['doctor', '--json', '--config', qarenConfig, '--device', device],
      { cwd: app, env: await this.#environment(), seconds: 300 },
    );
    let checks: { id: string; status: string }[];
    try {
      checks = (JSON.parse(answer.stdout) as { checks: typeof checks }).checks;
    } catch {
      return 'qaren doctor gave no answer';
    }
    // `--boot-device` pins the simulator's locale and keyboard itself at the start of the run.
    const failed = checks.filter((check) => check.status === 'fail' && check.id !== 'ios-lane');
    return failed.length > 0 ? `qaren doctor: ${failed.map((c) => c.id).join(', ')}` : null;
  }

  // The CLI's own live projection of one run. `missing` when the CLI says it has none (exit 1:
  // no such run, 2: not a run id, 3: no events); null when the answer could not be read, which a
  // later read may still get.
  async watch(runId: string): Promise<{ snapshot: unknown } | 'missing' | null> {
    const env = await this.#environment();
    const answer = await run(this.#config.qaren, ['watch', runId, '--json'], {
      cwd: this.#config.app,
      env,
      seconds: 30,
    });
    if (answer.code === 1 || answer.code === 2 || answer.code === 3) return 'missing';
    const snapshot = parseOrNull<unknown>(answer.code === 0 ? answer.stdout : null);
    return snapshot === null ? null : { snapshot };
  }

  async version(): Promise<string> {
    const env = await this.#environment();
    const answer = await run(this.#config.qaren, ['--version'], { env, seconds: 30 });
    return answer.stdout;
  }

  async isCleaned(runId: string): Promise<boolean> {
    return (await this.#short(['status', runId, '--json']))?.result === 'cleaned';
  }

  async cleanup(runId: string): Promise<boolean> {
    return (await this.#short(['cleanup', runId, '--json'], 1800))?.result === 'cleaned';
  }

  // The run that was started with this plan. The plan's path is unique to one attempt, and the CLI
  // records its own command line, so this also finds the run of a station that died. Its folder names
  // it, also when the record in there names another run: then its cleanup is owed, not done.
  findRun(folder: string, startedAt: string): string | null {
    const runs = join(this.#config.qarenHome, 'runs');
    for (const name of foldersIn(runs)) {
      const path = join(runs, name);
      // A second of slack: file times can be coarser than the clock.
      if ((statOrNull(path)?.mtimeMs ?? 0) < Date.parse(startedAt) - 1000) continue;
      if (askedDevice(this.#read(name), folder)) return name;
    }
    return null;
  }

  facts(runId: string): RunFacts {
    const record = this.#record(runId);
    const ended = record?.terminal && !record.terminal.cancelled;
    const reportable = readOrNull(join(this.#config.qarenHome, 'runs', runId, 'pr.json')) !== null;
    return {
      walked: Boolean(ended) && reportable,
      // Not `phase`, which cleanup overwrites. The CLI adds this once the app is launched and ready.
      appStarted: Boolean(record?.history?.some((entry) => entry.note === 'walking')),
      verdict: record?.terminal?.verdict ?? null,
    };
  }

  // The simulator that the run of this attempt still holds, or why that is not proven. The config
  // can name another one since a restart, and a run can give its lease back before its cleanup is
  // over. What `qaren status` refuses stays refused; it does not look at the lease of a run that was
  // building, so the holder is read here as well.
  async heldSimulator(
    runId: string,
    folder: string,
  ): Promise<{ udid: string } | { problem: string }> {
    const status = await this.#short(['status', runId, '--json']);
    if (!status) return { problem: 'qaren status gave no answer' };
    try {
      const record = this.#record(runId);
      const udid = record?.resources?.ios_simulator?.udid;
      if (status.failure?.phase === 'load' || !udid || askedDevice(record, folder) !== udid) {
        return { problem: 'its run.json is missing, damaged or of another run; put it back' };
      }
      const lease = record?.resources?.lease;
      const holder =
        status.outcomes?.device_lease_held !== 'fail' &&
        lease &&
        basename(lease.lock_dir).startsWith(`device-ios-${udid}-`) &&
        holderIn(lease.lock_dir);
      if (holder && holder.run_id === runId && holder.holder === lease.holder) return { udid };
      return { problem: 'the run has no valid lease of it' };
    } catch (error) {
      return { problem: `its files cannot be read: ${(error as Error).message}` };
    }
  }

  // Null for a record that names another run, which the CLI refuses as well.
  #record(runId: string): RunRecord | null {
    const record = this.#read(runId);
    return record?.run_id === runId ? record : null;
  }

  #read(name: string): RunRecord | null {
    return parseOrNull(readOrNull(join(this.#config.qarenHome, 'runs', name, 'run.json')));
  }

  async #long(
    args: string[],
    cwd: string,
    folder: string,
    verb: 'pr' | 'publish',
    onSpawn: (child: ChildProcess) => void,
  ) {
    return runToFiles(this.#config.qaren, args, {
      cwd,
      env: await this.#environment(),
      stdout: join(folder, `${verb}.json`),
      stderr: join(folder, `${verb}.log`),
      limitSeconds: this.#config.lastResortSeconds,
      graceSeconds: this.#config.stopGraceSeconds,
      onSpawn,
    });
  }

  async #short(args: string[], seconds = 120): Promise<Receipt | null> {
    const env = await this.#environment();
    const answer = await run(this.#config.qaren, args, { cwd: this.#config.app, env, seconds });
    return parseOrNull<Receipt>(answer.stdout);
  }
}

// The simulator that a run was started for, when this attempt started it. The CLI keeps its command
// line without quotes, so a path with spaces ends only where the station's next option begins.
function askedDevice(record: RunRecord | null, folder: string): string | null {
  const command: unknown = record?.prepare?.command;
  if (typeof command !== 'string') return null;
  const own = command.split(` --plan-file ${join(folder, 'plan.md')} --config `)[1] ?? '';
  const device = / --device (\S+)/.exec(own)?.[1] ?? '';
  // The CLI records the UUID in capitals, however the config writes it.
  return isSimulatorId(device) ? device.toUpperCase() : null;
}

// The CLI trusts a lease only when nothing in it is a link and nobody else can write it. It also
// refuses access lists that let others write, which Node cannot see.
function holderIn(folder: string): LeaseHolder | null {
  const path = join(folder, 'holder.json');
  const claim = lstatSync(folder, { throwIfNoEntry: false });
  const file = lstatSync(path, { throwIfNoEntry: false });
  const own = (entry: Stats) => entry.uid === process.getuid!() && (entry.mode & 0o022) === 0;
  if (!claim?.isDirectory() || !own(claim)) return null;
  if (!file?.isFile() || !own(file) || file.nlink !== 1) return null;
  return parseOrNull(readOrNull(path));
}

// A killed CLI leaves an empty or cut file, which says as much as none.
function parseOrNull<T>(text: string | null): T | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

// Finder leaves files of its own between the run folders.
function foldersIn(path: string): string[] {
  try {
    const entries = readdirSync(path, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function statOrNull(path: string) {
  return statSync(path, { throwIfNoEntry: false });
}
