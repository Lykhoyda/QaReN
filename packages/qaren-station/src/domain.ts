// The station's language and rules. Nothing here reads a clock, a file or a process.

export const LABEL = 'needs-qa';
export const MAX_ATTEMPTS = 2;
export const MAX_BUSY_POLLS = 10;
// A network fault or a short disk squeeze passes sooner, and is not worth a comment.
const PREFLIGHT_NOTE_MS = 5 * 60 * 1000;

// An open pull request that carries the label, as one poll saw it.
export interface Request {
  pr: number;
  head: string;
  // Its branch is in another repository, where a push needs no write access to this one.
  fork: boolean;
  author: string | null;
  eventId: string;
  labeledAt: string;
}

export type NoticedBy = 'webhook' | 'poll';

export type Stage =
  | 'queued'
  | 'planning'
  | 'running'
  | 'reporting'
  | 'noting'
  // `qaren publish` posted the report.
  | 'done'
  // The station's own note ended the job.
  | 'noted'
  // The label was removed or the pull request closed before the job started.
  | 'dropped'
  // GitHub kept refusing the note; nothing more is tried for this request.
  | 'abandoned';

export interface Refusal {
  code: string;
  phase: string;
}

export interface Attempt {
  number: number;
  startedAt: string;
  runId: string | null;
  outcome: 'running' | 'walked' | 'interrupted' | 'stopped' | 'busy' | 'signed-out' | 'refused';
  refusal: Refusal | null;
  cleanup: 'unknown' | 'cleaned' | 'unproven';
  // The simulator it was started for. The config can name another one by the time it is settled.
  // Missing when an older version of the station started it.
  device?: string;
  // For a run that was cut off: the calls of `simctl shutdown`, and what is wrong with the last one.
  shutdown: { tries: number; problem: string | null } | null;
  // The app was up and the walk began. Kept here too, because the CLI's record can get lost.
  appStarted: boolean;
  // `qaren publish` calls for this run, and those that the station's time limit ended.
  publishes: number;
  publishTimeouts: number;
  // A sign-in lost while publishing has already given this run its one more publish.
  publishSignedOut: boolean;
}

export interface Job {
  id: string;
  pr: number;
  author: string | null;
  fork: boolean;
  // The commit the label asked for. No other one runs or is reported for this job.
  head: string;
  // A commit was pushed after the label, or GitHub does not clearly say that none was.
  moved: boolean;
  eventId: string;
  labeledAt: string;
  noticedBy: NoticedBy;
  stage: Stage;
  stageSince: string;
  planSource: 'staged' | 'default' | null;
  // Whether the requested commit carries the app's sign-in block.
  signInBlock: 'present' | 'missing' | 'not-configured' | 'unknown' | null;
  attempts: Attempt[];
  busyPolls: number;
  refusal: Refusal | null;
  noteTries: number;
  verdict: string | null;
  reportUrl: string | null;
  noteUrl: string | null;
  // The start of the last pause this request was told about, or whose note GitHub kept refusing.
  pauseNoted: string | null;
  pauseTries: number;
  // A pause that ended before its note could be posted.
  pauseOwed: Pause | null;
}

export type PauseCause = 'preflight' | 'cleanup-unproven' | 'device-busy' | 'process-still-running';

export interface Pause {
  cause: PauseCause;
  detail: string;
  since: string;
  runId: string | null;
}

export const ACTIVE: readonly Stage[] = ['planning', 'running', 'reporting', 'noting'];
const ENDED: readonly Stage[] = ['done', 'noted', 'dropped', 'abandoned'];

export const isActive = (job: Job): boolean => ACTIVE.includes(job.stage);
export const isEnded = (job: Job): boolean => ENDED.includes(job.stage);

export function enter(job: Job, stage: Stage, now: string): void {
  job.stage = stage;
  job.stageSince = now;
}

export const jobId = (request: Pick<Request, 'pr' | 'head' | 'eventId'>): string =>
  `${request.pr}-${request.head.slice(0, 12)}-${request.eventId.replace(/[^A-Za-z0-9]/g, '').slice(-16)}`;

function newJob(request: Request, now: string, noticedBy: NoticedBy): Job {
  return {
    id: jobId(request),
    pr: request.pr,
    author: request.author,
    fork: request.fork,
    head: request.head,
    moved: false,
    eventId: request.eventId,
    labeledAt: request.labeledAt,
    noticedBy,
    stage: 'queued',
    stageSince: now,
    planSource: null,
    signInBlock: null,
    attempts: [],
    busyPolls: 0,
    refusal: null,
    noteTries: 0,
    verdict: null,
    reportUrl: null,
    noteUrl: null,
    pauseNoted: null,
    pauseTries: 0,
    pauseOwed: null,
  };
}

// What GitHub shows now about a job that waits. Without a request the label is off or the pull
// request closed: that is a withdrawal, which gets no answer.
export function refresh(
  job: Job,
  request: Pick<Request, 'head' | 'eventId'> | undefined,
  now: string,
): void {
  if (job.stage !== 'queued') return;
  // Removed and added again since the last look: a new request, with its own place in the order.
  const replaced = request?.eventId !== job.eventId && attemptsUsed(job) === 0;
  if (!request || replaced) enter(job, 'dropped', now);
  else job.moved ||= request.head !== job.head;
}

// Folds one complete poll into the jobs. One label event is one request for one commit, and a pull
// request has at most one job that has not ended: a run in progress answers for its pull request
// until it ends.
export function reconcile(
  jobs: Job[],
  requests: Request[],
  now: string,
  noticedBy: NoticedBy,
  askedAt: number,
): void {
  // The poll may show what was before these moved on, so the next one decides about them. A stage
  // from after `now` only says that the clock was set back.
  const movedOn = jobs.filter((job) => {
    const since = Date.parse(job.stageSince);
    return askedAt <= since && since <= Date.parse(now);
  });
  for (const job of jobs) {
    const request = requests.find((r) => r.pr === job.pr);
    if (!request && movedOn.includes(job)) continue;
    refresh(job, request, now);
    if (request && job.stage === 'queued') job.fork = request.fork;
  }
  for (const request of requests) {
    const own = jobs.filter((job) => job.pr === request.pr);
    if (own.some((job) => !isEnded(job) || movedOn.includes(job))) continue;
    if (own.some((job) => job.eventId === request.eventId && job.stage !== 'dropped')) continue;
    const job = newJob(request, now, noticedBy);
    // A dropped request can come back with the same event; its job folder must not be reused.
    const again = jobs.filter((other) => other.id.startsWith(job.id)).length;
    if (again > 0) job.id = `${job.id}-${again + 1}`;
    jobs.push(job);
  }
}

// A request that only gets its answer, because its code must not run here.
export const isBarred = (job: Job): boolean => job.fork || job.moved;

// The next request that may run. Barred ones are left out here, where every run comes from: one can
// arrive at any moment, also while the station waits for something else.
export function nextQueued(jobs: Job[]): Job | undefined {
  return jobs
    .filter((job) => job.stage === 'queued' && !isBarred(job))
    .sort((a, b) => Date.parse(a.labeledAt) - Date.parse(b.labeledAt) || a.pr - b.pr)[0];
}

// `qaren pr` refuses a held device before it changes anything, so that is a wait, not an attempt.
// Stopping the station on purpose or losing its sign-in says nothing about the pull request either.
const FREE: readonly Attempt['outcome'][] = ['busy', 'stopped', 'signed-out'];

const attemptsUsed = (job: Job): number =>
  job.attempts.filter((attempt) => !FREE.includes(attempt.outcome)).length;

export const hasAttemptLeft = (job: Job): boolean => attemptsUsed(job) < MAX_ATTEMPTS;

export type Next = 'report' | 'retry' | 'wait' | 'pause' | 'note';

export function afterAttempt(job: Job, attempt: Attempt): Next {
  switch (attempt.outcome) {
    case 'walked':
      return 'report';
    case 'busy':
      return job.busyPolls >= MAX_BUSY_POLLS ? 'pause' : 'wait';
    case 'signed-out':
      return 'wait';
    case 'stopped':
      return 'retry';
    case 'interrupted':
      return hasAttemptLeft(job) ? 'retry' : 'note';
    default:
      return attempt.appStarted && hasAttemptLeft(job) ? 'retry' : 'note';
  }
}

// Something other than the run ended it, so it may not have given its simulator back.
export const wasCutOff = (attempt: Attempt): boolean =>
  ['STATION_TIME_LIMIT', 'RUN_INTERRUPTED', 'RUN_CANCELLED'].includes(attempt.refusal?.code ?? '');

export const SHUTDOWN_TRIES = 3;
export function owesShutdown(attempt: Attempt): boolean {
  const { tries, problem } = attempt.shutdown ?? { tries: 0, problem: 'not tried yet' };
  return wasCutOff(attempt) && problem !== null && tries < SHUTDOWN_TRIES;
}

// What is wrong is in the finished run itself: publishing it again never helps, a new run can.
const SPOILED_RUN_CODES = [
  'CANDIDATE_DRIFTED',
  'CANDIDATE_UNAVAILABLE',
  'OWNERSHIP_UNPROVEN',
  'RUN_RECORD_INVALID',
  'RUN_RECORD_UNAVAILABLE',
];

export const runIsSpoiled = (code: string): boolean => SPOILED_RUN_CODES.includes(code);

// Any other `failed` is a transport failure that a retry can heal. A `refused` publication is final.
export const publishIsFinal = (result: string, code: string): boolean =>
  result === 'refused' || runIsSpoiled(code);

// Only a code-shaped value from a receipt ever reaches a pull request.
export const publicCode = (code: string): string =>
  /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'UNKNOWN';

const PHASES: Record<string, string> = {
  config: 'while reading the app configuration',
  validate: 'while reading the app configuration',
  preflight: 'while checking the Mac, before the app was built',
  prereqs: 'while checking the Mac, before the app was built',
  plan: 'while preparing the test plan',
  pr: 'while checking out the pull request',
  deps: 'while installing dependencies',
  build: 'while building the app',
  build_decision: 'while building the app',
  fresh_install: 'while installing the app',
  boot_device: 'while starting the simulator',
  device: 'while starting the simulator',
  lease: 'while reserving the simulator',
  attach: 'while connecting to the app',
  prove: 'while connecting to the app',
  core: 'while connecting to the app',
  walk: 'while walking the plan',
  verify: 'while checking that the tested commit did not change',
  publish: 'while posting the report',
  interrupted: 'because the run was interrupted',
  time_limit: 'because the run passed the station time limit',
};

export const noteMarker = (job: Job): string =>
  `<!-- qaren-station: note pr=${job.pr} head=${job.head} event=${job.eventId} -->`;

export function noteBody(job: Job, refusal: Refusal): string {
  const where = PHASES[refusal.phase] ?? 'before it reached a result';
  return [
    noteMarker(job),
    '**QaReN could not report on this pull request.**',
    '',
    `The QA run of commit \`${job.head.slice(0, 7)}\` ended ${where}.`,
    '',
    `Refusal code: \`${publicCode(refusal.code)}\``,
    '',
    `Add the \`${LABEL}\` label again to ask for another run.`,
    '',
  ].join('\n');
}

// A run executes the pull request's code on this Mac. So only a branch that takes write access to
// push to is tested, and only the commit that somebody put the label on.
export const forkBody = (job: Job): string =>
  [
    noteMarker(job),
    '**QaReN does not test pull requests from forks.**',
    '',
    'A test run executes the code of the pull request, so it needs a branch in this repository.',
    '',
    `Push the branch to this repository, open a pull request from it and add \`${LABEL}\` there.`,
    '',
  ].join('\n');

export const movedBody = (job: Job): string =>
  [
    noteMarker(job),
    '**QaReN did not test the newest commit.**',
    '',
    `The newest commit came after \`${LABEL}\` was added, or GitHub does not show which came first. The label counts only for the commit it was put on.`,
    '',
    `Add \`${LABEL}\` again to have the newest commit tested.`,
    '',
  ].join('\n');

export const pauseMarker = (job: Job, pause: Pause): string =>
  `<!-- qaren-station: pause pr=${job.pr} event=${job.eventId} since=${pause.since} -->`;

const PAUSES: Record<PauseCause, string> = {
  preflight: 'The Mac that runs QA did not pass its own check.',
  'cleanup-unproven': 'The Mac that runs QA could not prove that an earlier run was cleaned up.',
  'device-busy': 'The simulator that runs QA is in use by something else.',
  'process-still-running': 'An earlier run on the Mac that runs QA has not ended.',
};

export const pauseBody = (job: Job, pause: Pause, ended: boolean): string =>
  [
    pauseMarker(job, pause),
    ended ? '**QaReN was paused.**' : '**QaReN is paused.**',
    '',
    PAUSES[pause.cause],
    '',
    ended
      ? 'It is working again. This request kept its place and runs without a new label.'
      : `This request keeps its place: leave \`${LABEL}\` on and it runs once the station is working again.`,
    '',
  ].join('\n');

export function told(job: Job, pause: Pause): void {
  job.pauseNoted = pause.since;
  job.pauseTries = 0;
  job.pauseOwed = null;
}

// Each waiting request is told, once the pause has outlived a problem that passes by itself.
export const pauseIsAnnounced = (pause: Pause, now: number, pollMs: number): boolean =>
  now - Date.parse(pause.since) >= (pause.cause === 'preflight' ? PREFLIGHT_NOTE_MS : pollMs);
