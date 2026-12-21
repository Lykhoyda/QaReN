// What the board shows: numbers, handles, stages, times, verdicts and links. Nothing here reads a
// clock, a file or a process, and nothing a person wrote or the app showed can reach the page.
import { isEnded, publicCode, type Job, type PauseCause } from '../domain.ts';
import type { State } from '../store.ts';

export type Lane = 'waiting' | 'planning' | 'running' | 'reporting' | 'finished';

// Counted from the CLI's own live projection of a run. `total` is every step but a declaration, as
// the CLI counts them, so it never shrinks when a step is retried or cut off. `stage` is the CLI
// stage in progress.
export interface StepCount {
  total: number;
  passed: number;
  failed: number;
  running: number;
  stage: CliStage | null;
}

// The CLI's stage names, as `qaren watch --json` gives them. Any other value is dropped.
export const CLI_STAGES = [
  'preflight',
  'deps',
  'build_decision',
  'host_wait',
  'build_lock_wait',
  'prebuild',
  'native_build',
  'install_launch_ready',
  'verify',
  'attach',
  'steps',
  'recording',
  'cleanup',
] as const;
export type CliStage = (typeof CLI_STAGES)[number];

// `reported`: a report is posted, but its verdict was not kept, as after a recovered publish.
export type Outcome =
  | 'PASS'
  | 'FAIL'
  | 'REFUSED'
  | 'reported'
  | 'noted'
  | 'abandoned'
  | 'withdrawn'
  | null;

export interface Row {
  pr: number;
  author: string | null;
  stage: Job['stage'];
  attempt: number;
  steps: StepCount | null;
  // The times elapsed time is counted between. `endedAt` is null while the job goes on.
  since: string;
  endedAt: string | null;
  outcome: Outcome;
  refusalCode: string | null;
  planSource: Job['planSource'];
  link: string | null;
  // The link is the report, not the station's note.
  reported: boolean;
  // The station saved a report or a note for this job.
  posted: boolean;
}

export type Simulator = 'booted' | 'shutdown' | 'missing' | 'unknown';

export interface Health {
  // The last look at GitHub that worked, and whether the latest one failed.
  lastPollAt: string | null;
  lastPollFailed: boolean;
  simulator: Simulator;
  qaren: string | null;
  pause: { cause: PauseCause; since: string } | null;
}

export interface Board {
  schema: 'qaren-station-board/1';
  now: string;
  lanes: Record<Lane, Row[]>;
  health: Health;
}

// The run whose steps a row shows. `active`: its job goes on, so the run can still change.
export interface ShownRun {
  runId: string;
  active: boolean;
}

export interface Facts {
  steps(runId: string): StepCount | null;
  simulator(): Simulator;
  qaren(): string | null;
}

const LANE: Record<Job['stage'], Lane> = {
  queued: 'waiting',
  planning: 'planning',
  running: 'running',
  reporting: 'reporting',
  noting: 'reporting',
  done: 'finished',
  noted: 'finished',
  abandoned: 'finished',
  dropped: 'finished',
};

const OUTCOME: Partial<Record<Job['stage'], Outcome>> = {
  noted: 'noted',
  abandoned: 'abandoned',
  dropped: 'withdrawn',
};

const VERDICTS: readonly string[] = ['PASS', 'FAIL', 'REFUSED'];

// Only an address on github.com is drawn as a link.
const githubLink = (url: string | null): string | null =>
  url && /^https:\/\/github\.com\/[A-Za-z0-9._/#-]+$/.test(url) ? url : null;

// A GitHub login of at most 39 characters; a managed account's ends in `_` and its enterprise's
// shortcode, within that limit.
const handle = (author: string | null): string | null =>
  author &&
  /^[A-Za-z0-9-]+(_[A-Za-z0-9]+)?(\[bot\])?$/.test(author) &&
  author.replace(/\[bot\]$/, '').length <= 39
    ? author
    : null;

// A waiting job counts from its label; one at work counts from its first run, which starts only
// once its plan is ready, so a planning job counts from entering planning.
const since = (job: Job): string =>
  job.stage === 'queued'
    ? job.labeledAt
    : (job.attempts[0]?.startedAt ?? (job.stage === 'planning' ? job.stageSince : job.labeledAt));

function row(job: Job, facts: Facts): Row {
  const last = job.attempts.at(-1);
  const ended = isEnded(job);
  // A job reported on its second run keeps the first run's refusal: the report is its answer.
  const outcome =
    job.stage === 'done'
      ? job.verdict && VERDICTS.includes(job.verdict)
        ? (job.verdict as Outcome)
        : 'reported'
      : (OUTCOME[job.stage] ?? null);
  return {
    pr: job.pr,
    author: handle(job.author),
    stage: job.stage,
    attempt: job.attempts.length,
    steps: last?.runId ? facts.steps(last.runId) : null,
    since: since(job),
    endedAt: ended ? job.stageSince : null,
    outcome,
    refusalCode: job.stage === 'noted' && job.refusal ? publicCode(job.refusal.code) : null,
    planSource: job.planSource,
    link: githubLink(job.reportUrl ?? job.noteUrl),
    reported: job.reportUrl !== null,
    posted: job.reportUrl !== null || job.noteUrl !== null,
  };
}

const shown = (state: State, dayStart: number): Job[] =>
  state.jobs.filter((job) => !isEnded(job) || Date.parse(job.stageSince) >= dayStart);

export function shownRuns(state: State, dayStart: number): ShownRun[] {
  return shown(state, dayStart).flatMap((job) => {
    const runId = job.attempts.at(-1)?.runId;
    return runId ? [{ runId, active: !isEnded(job) }] : [];
  });
}

// `dayStart`: the start of today on the station's clock. Ended jobs from before it are left out.
export function boardOf(state: State, facts: Facts, now: number, dayStart: number): Board {
  const lanes: Record<Lane, Row[]> = {
    waiting: [],
    planning: [],
    running: [],
    reporting: [],
    finished: [],
  };
  for (const job of shown(state, dayStart)) lanes[LANE[job.stage]].push(row(job, facts));
  lanes.waiting.sort((a, b) => Date.parse(a.since) - Date.parse(b.since) || a.pr - b.pr);
  lanes.finished.sort((a, b) => Date.parse(b.endedAt!) - Date.parse(a.endedAt!));
  const { pause } = state;
  return {
    schema: 'qaren-station-board/1',
    now: new Date(now).toISOString(),
    lanes,
    health: {
      lastPollAt: state.lastPollAt,
      lastPollFailed: state.lastPollError !== null,
      simulator: facts.simulator(),
      qaren: facts.qaren(),
      pause: pause && { cause: pause.cause, since: pause.since },
    },
  };
}

// From one `qaren watch <run> --json` snapshot, only counts and a known stage name are kept.
export function countSteps(snapshot: unknown): StepCount | null {
  const { steps, stages } = (snapshot ?? {}) as { steps?: unknown; stages?: unknown };
  if (!Array.isArray(steps) || !Array.isArray(stages)) return null;
  const outcomes = steps.map((step) => (step as { outcome?: unknown })?.outcome);
  const running = stages.filter((stage) => (stage as { state?: unknown })?.state === 'running') as {
    name?: unknown;
  }[];
  // A wait for memory or a build slot runs beside its parent stage and says more about the delay.
  const current =
    running.find(({ name }) => name === 'host_wait' || name === 'build_lock_wait') ?? running[0];
  return {
    total: outcomes.filter((outcome) => outcome !== 'declared').length,
    passed: outcomes.filter((outcome) => outcome === 'pass').length,
    failed: outcomes.filter((outcome) => outcome === 'fail').length,
    running: outcomes.filter((outcome) => outcome === 'running').length,
    stage: CLI_STAGES.find((name) => name === current?.name) ?? null,
  };
}

// The version line of `qaren --version`, such as `2.7.0-dev.0123456789ab` for a source build.
export function qarenVersion(output: string): string | null {
  return /^qaren ([0-9A-Za-z.+-]{1,64})\s*$/.exec(output)?.[1] ?? null;
}
