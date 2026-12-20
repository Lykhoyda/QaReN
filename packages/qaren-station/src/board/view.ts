// What the board shows: numbers, handles, stages, times, verdicts and links. Nothing here reads a
// clock, a file or a process, and nothing a person wrote or the app showed can reach the page.
import { isEnded, publicCode, type Job, type PauseCause } from '../domain.ts';
import type { State } from '../store.ts';

export type Lane = 'waiting' | 'planning' | 'running' | 'reporting' | 'finished';

// Counted from the CLI's own live projection of a run. `stage` is the CLI stage in progress.
export interface StepCount {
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

export type Outcome = 'PASS' | 'FAIL' | 'noted' | 'abandoned' | 'withdrawn' | null;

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
}

export type Simulator = 'booted' | 'shutdown' | 'missing' | 'unknown';

export interface Health {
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

// Only a link to the repository's own pages is drawn; a receipt holds no other kind.
const githubLink = (url: string | null): string | null =>
  url && /^https:\/\/github\.com\/[A-Za-z0-9._/#-]+$/.test(url) ? url : null;

const handle = (author: string | null): string | null =>
  author && /^[A-Za-z0-9-]{1,39}(\[bot\])?$/.test(author) ? author : null;

function row(job: Job, facts: Facts): Row {
  const last = job.attempts.at(-1);
  const ended = isEnded(job);
  // A job reported on its second run keeps the first run's refusal: the report is its answer.
  const outcome =
    job.stage === 'done'
      ? job.verdict === 'PASS' || job.verdict === 'FAIL'
        ? job.verdict
        : null
      : (OUTCOME[job.stage] ?? null);
  return {
    pr: job.pr,
    author: handle(job.author),
    stage: job.stage,
    attempt: job.attempts.length,
    steps: last?.runId ? facts.steps(last.runId) : null,
    since: job.stage === 'queued' ? job.labeledAt : (job.attempts[0]?.startedAt ?? job.labeledAt),
    endedAt: ended ? job.stageSince : null,
    outcome,
    refusalCode: job.stage === 'noted' && job.refusal ? publicCode(job.refusal.code) : null,
    planSource: job.planSource,
    link: githubLink(job.stage === 'done' ? job.reportUrl : (job.noteUrl ?? job.reportUrl)),
  };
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
  for (const job of state.jobs) {
    if (isEnded(job) && Date.parse(job.stageSince) < dayStart) continue;
    lanes[LANE[job.stage]].push(row(job, facts));
  }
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
  const current = stages.find((stage) => (stage as { state?: unknown })?.state === 'running') as
    | { name?: unknown }
    | undefined;
  return {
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
