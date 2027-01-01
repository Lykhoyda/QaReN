import type { ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statfsSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { StationFacts } from './board/facts.ts';
import { BoardServer } from './board/server.ts';
import { boardOf, shownRuns } from './board/view.ts';
import type { Config } from './config.ts';
import {
  afterAttempt,
  enter,
  forkBody,
  hasAttemptLeft,
  isBarred,
  MAX_ATTEMPTS,
  isActive,
  movedBody,
  nextQueued,
  noteBody,
  noteMarker,
  pauseBody,
  pauseIsAnnounced,
  pauseMarker,
  publishIsFinal,
  runIsSpoiled,
  reconcile,
  refresh,
  owesShutdown,
  told,
  SHUTDOWN_TRIES,
  wasCutOff,
  type Attempt,
  type Job,
  type NoticedBy,
  type Pause,
  type PauseCause,
  type Request,
} from './domain.ts';
import { GitHub, type Comment, type PullRequest, type SignIn } from './github.ts';
import { commandLines, run } from './processes.ts';
import { Qaren, type RunFacts } from './qaren.ts';
import { pause, Polling, type RequestSource } from './requests.ts';
import { Store } from './store.ts';
import { readSecret, Webhook, type Receiver } from './webhook.ts';

const ENVIRONMENT = [
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PATH',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'DEVELOPER_DIR',
];
const SIGNED_OUT = 'GITHUB_AUTH_UNAVAILABLE';
const HEAD_MOVED = 'PR_HEAD_MOVED';
const RUN_ID_POLL_MS = 500;
const GONE_POLL_MS = 500;
const REFUSAL_LOG_MS = 60_000;

// `again`: there may be more to do now. `idle`: nothing until a request arrives or the next look.
// `later`: something was refused, so wait a full interval even if a request arrives.
type Step = 'again' | 'idle' | 'later';

export class Station {
  readonly #config: Config;
  readonly #signIn: SignIn;
  readonly #log: (line: string) => void;
  readonly #store: Store;
  readonly #github: GitHub;
  readonly #qaren: Qaren;
  readonly #source: RequestSource;
  readonly #stop = new AbortController();
  #walk: ChildProcess | null = null;
  // A state file from before a restart may name labels that are gone by now.
  #heard = false;
  #wake = new AbortController();

  constructor(config: Config, signIn: SignIn, log: (line: string) => void) {
    this.#config = config;
    this.#signIn = signIn;
    this.#log = log;
    this.#store = new Store(config.state, config.repository);
    const environment = () => this.#environment();
    this.#github = new GitHub(config.repository, environment);
    this.#qaren = new Qaren(config, environment);
    this.#source = new Polling(this.#github, config.pollSeconds);
  }

  async run(): Promise<void> {
    const receive = {
      requests: (all: Request[], by: NoticedBy, askedAt: number) => this.#receive(all, by, askedAt),
      failed: (error: unknown) => {
        this.#store.state.lastPollError = messageOf(error);
        this.#log(`looking for requests failed: ${messageOf(error)}`);
        this.#saveIfPossible();
      },
    };
    await Promise.all([
      this.#source.watch(receive, this.#stop.signal),
      this.#listen(),
      this.#showBoard(),
      this.#workLoop(),
    ]);
  }

  // The board reads what the station holds in memory, and it never writes. Its failure holds
  // nothing back: it is tried again at every poll interval.
  async #showBoard(): Promise<void> {
    const { board, device, pollSeconds } = this.#config;
    if (!board) return;
    const facts = new StationFacts(
      this.#qaren,
      device,
      () => this.#environment(),
      this.#stop.signal,
    );
    const read = async () => {
      const day = new Date();
      day.setHours(0, 0, 0, 0);
      await facts.refresh(shownRuns(this.#store.state, day.getTime()));
      return boardOf(this.#store.state, facts, Date.now(), day.getTime());
    };
    let down: string | null = null;
    const receiver = {
      listening: () => {
        down = null;
        this.#log(`board: listening on 127.0.0.1:${board.port}`);
      },
      failed: (error: unknown) => {
        if (down !== messageOf(error)) this.#log(`board is down: ${messageOf(error)}`);
        down = messageOf(error);
      },
    };
    await new BoardServer(board, read).serve(receiver, this.#stop.signal, pollSeconds);
  }

  // Calls only bring the next look forward, so nothing here can stop the station from polling.
  async #listen(): Promise<void> {
    const { webhook, repository, pollSeconds } = this.#config;
    const { state } = this.#store;
    state.webhook = webhook && {
      listening: false,
      lastCallAt: state.webhook?.lastCallAt ?? null,
      error: null,
    };
    this.#store.save();
    const status = state.webhook;
    if (!webhook || !status) return;
    let refusalLoggedAt = 0;
    const receiver: Receiver = {
      listening: () => {
        Object.assign(status, { listening: true, error: null });
        this.#saveIfPossible();
        this.#log(`webhook: listening on 127.0.0.1:${webhook.port}`);
      },
      called: (labelled) => {
        status.lastCallAt = now();
        this.#saveIfPossible();
        if (labelled) this.#source.hint();
      },
      failed: (error) => {
        if (status.error !== messageOf(error)) this.#log(`webhook is down: ${messageOf(error)}`);
        Object.assign(status, { listening: false, error: messageOf(error) });
        this.#saveIfPossible();
      },
      refused: (code) => {
        // Strangers will call a public address all day; their calls must not fill the log.
        if (Date.now() - refusalLoggedAt < REFUSAL_LOG_MS) return;
        refusalLoggedAt = Date.now();
        this.#log(`webhook: refused a call with ${code}`);
      },
    };
    await new Webhook(webhook, repository).serve(receiver, this.#stop.signal, pollSeconds);
  }

  // Why GitHub's calls cannot be received, or null. It holds no job back.
  webhookProblem(): string | null {
    try {
      if (this.#config.webhook) readSecret(this.#config.webhook.secretFile);
      return null;
    } catch (error) {
      return messageOf(error);
    }
  }

  // Cancels a run in progress, which tears itself down, and lets a report being posted finish.
  stop(): void {
    this.#stop.abort();
    this.#walk?.kill('SIGTERM');
    this.#wake.abort();
  }

  // Why no run can start now, or null. Cheapest first.
  async preflight(): Promise<string | null> {
    const { app, qarenConfig, qarenHome, minimumFreeGiB, machine } = this.#config;
    const host = hostname();
    // Asked before every job, because a computer's name can change while the station runs.
    if (
      [host, host.split('.')[0], userInfo().username].some((own) => own?.toLowerCase() === machine)
    ) {
      return "machine in the station config must not be this computer's host name or user name";
    }
    const settings = textOf(qarenConfig);
    if (settings === null) return 'the app config cannot be read';
    // Without it `qaren publish` could push saved blocks to a pull request's branch.
    if (!/^keepBlocksLocal:\s*true\s*(#.*)?$/m.test(settings)) {
      return 'the app config must set keepBlocksLocal: true';
    }
    const plan = defaultPlanProblem(this.#config);
    if (plan) return plan;
    const disk = statfsSync(existsSync(qarenHome) ? qarenHome : dirname(qarenHome));
    const free = (disk.bavail * disk.bsize) / 2 ** 30;
    if (free < minimumFreeGiB) return `${free.toFixed(0)} GiB free, below ${minimumFreeGiB} GiB`;
    const env = await this.#environment();
    const signIn = await this.#signIn.problem(env);
    if (signIn) return signIn;
    const fetched = await run('git', ['-C', app, 'fetch', '--quiet', 'origin'], {
      env: { ...env, GIT_TERMINAL_PROMPT: '0' },
    });
    if (fetched.code !== 0) return 'git cannot fetch the repository';
    return this.#qaren.doctor();
  }

  async #environment(): Promise<NodeJS.ProcessEnv> {
    // A service started at login has no locale, and CocoaPods fails without a UTF-8 one.
    const env: NodeJS.ProcessEnv = { LANG: 'en_US.UTF-8' };
    for (const name of [...ENVIRONMENT, ...this.#config.passEnvironment]) {
      if (process.env[name] !== undefined) env[name] = process.env[name];
    }
    return { ...env, ...(await this.#signIn.environment()) };
  }

  get #pollMs(): number {
    return this.#config.pollSeconds * 1000;
  }

  get #stopping(): boolean {
    return this.#stop.signal.aborted;
  }

  // --- Requests ---

  #receive(requests: Request[], noticedBy: NoticedBy, askedAt: number): void {
    const { state } = this.#store;
    const known = new Set(state.jobs);
    reconcile(state.jobs, requests, now(), noticedBy, askedAt);
    this.#store.forgetOld(requests, Date.now());
    state.lastPollAt = now();
    state.lastPollError = null;
    this.#store.save();
    this.#heard = true;
    for (const job of state.jobs)
      if (!known.has(job)) this.#say(job, `queued, noticed by ${noticedBy}`);
    this.#wake.abort();
  }

  // One pass tells each waiting request about one pause: one that ended untold goes first.
  async #explainPauses(): Promise<void> {
    const { state } = this.#store;
    const untold = (job: Job): Pause | null => {
      if (job.stage !== 'queued' || isBarred(job)) return null;
      if (job.pauseOwed) return job.pauseOwed;
      const { pause } = state;
      if (!pause || job.pauseNoted === pause.since) return null;
      return pauseIsAnnounced(pause, Date.now(), this.#pollMs) ? pause : null;
    };
    for (const job of state.jobs) {
      const pause = untold(job);
      if (!pause) continue;
      try {
        const found = await this.#github.read(job.pr);
        const marker = pauseMarker(job, pause);
        const posted = found.ownComments.some((c) => c.body.startsWith(marker));
        if (!posted && (found.eventId === null || untold(job) !== pause)) continue;
        if (posted) told(job, pause);
        else await this.#postPauseNote(job, pause);
      } catch (error) {
        // One pull request that cannot be read must not keep the others from hearing.
        this.#say(job, `pause note failed: ${messageOf(error)}`);
        continue;
      }
      this.#store.save();
    }
  }

  // Like the note that ends a job: a refused comment is tried a few times, then given up.
  async #postPauseNote(job: Job, pause: Pause): Promise<void> {
    const file = join(this.#folder(job), 'pause.md');
    try {
      await this.#github.comment(job.pr, file, pauseBody(job, pause, job.pauseOwed === pause));
      told(job, pause);
      this.#say(job, 'pause note posted');
    } catch (error) {
      job.pauseTries += 1;
      if (job.pauseTries > this.#config.publishRetrySeconds.length) told(job, pause);
      this.#say(job, `pause note refused: ${messageOf(error)}`);
    }
  }

  // --- Jobs ---

  async #workLoop(): Promise<void> {
    while (!this.#stopping) {
      this.#wake = new AbortController();
      let next: Step = 'later';
      try {
        next = await this.#step();
        if (next !== 'again') await this.#explainPauses();
      } catch (error) {
        this.#log(`trying again: ${messageOf(error)}`);
      }
      const wait = this.#pollMs;
      if (next === 'idle') await pause(wait, this.#wake.signal);
      if (next === 'later') await this.#sleep(wait);
    }
  }

  // Moves one job as far as it goes.
  async #step(): Promise<Step> {
    const { state } = this.#store;
    // Found here only after a restart or a failed step: every stage picks up where it was.
    const active = state.jobs.find(isActive);
    if (active) return this.#resume(active);
    // Answered without the simulator, so only a job in progress holds it back.
    const barred = this.#heard && state.jobs.find((job) => job.stage === 'queued' && isBarred(job));
    if (barred) {
      this.#enter(barred, 'noting');
      return this.#note(barred);
    }
    if (!(await this.#lift())) return 'idle';
    const job = this.#heard ? nextQueued(state.jobs) : undefined;
    if (!job) {
      // Only a waiting request finds out whether the simulator is still busy.
      if (this.#heard) this.#unpause('device-busy');
      // A fault that passed must not stand until the next request and count as a long one.
      if (state.pause?.cause !== 'preflight') return 'idle';
    }
    const problem = await this.preflight();
    if (problem) {
      this.#pause('preflight', problem, null);
      return 'later';
    }
    this.#unpause('preflight');
    if (!job) return 'idle';
    // What could not be told during the pause comes before the run, not after it.
    await this.#explainPauses();
    const { open, head, branch, eventId } = await this.#github.read(job.pr);
    refresh(job, open && eventId ? { head, eventId } : undefined, now());
    if (job.stage === 'queued' && !job.moved) {
      job.moved = !(await this.#github.stoodAt(branch, job.head, job.labeledAt));
    }
    this.#store.save();
    // A withdrawn request is dropped, and a commit that came too late only gets its answer.
    if (nextQueued(state.jobs) !== job || this.#stopping) return 'again';
    return this.#start(job);
  }

  async #resume(job: Job): Promise<Step> {
    this.#say(job, `resuming at ${job.stage}`);
    switch (job.stage) {
      case 'planning':
        // Nothing ran yet, and the label or the commit may have changed since. Only the queue leads
        // to a run, through the checks before it.
        this.#enter(job, 'queued');
        return 'again';
      case 'running': {
        const attempt = job.attempts.at(-1)!;
        // The CLI ends itself when its station dies; its teardown must finish first.
        if (!(await this.#gone([this.#attemptFolder(job, attempt)]))) return 'later';
        return this.#settle(job, attempt, false);
      }
      case 'reporting':
        return this.#report(job);
      default:
        return this.#note(job);
    }
  }

  async #start(job: Job): Promise<Step> {
    this.#enter(job, 'planning');
    if (job.attempts.at(-1)?.outcome === 'busy') {
      // A busy simulator is tried at every poll, perhaps all night: those tries share one folder.
      rmSync(this.#attemptFolder(job, job.attempts.pop()!), { recursive: true, force: true });
    }
    const attempt: Attempt = {
      number: job.attempts.length + 1,
      // The board counts a job's time from here, through planning and running alike.
      startedAt: job.stageSince,
      runId: null,
      outcome: 'running',
      refusal: null,
      cleanup: 'unknown',
      // As the CLI records it, however the config writes it.
      device: this.#config.device.toUpperCase(),
      shutdown: null,
      appStarted: false,
      publishes: 0,
      publishTimeouts: 0,
      publishSignedOut: false,
    };
    const folder = this.#attemptFolder(job, attempt);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const staged = join(this.#config.state, 'plans', `${job.pr}.md`);
    job.planSource = existsSync(staged) ? 'staged' : 'default';
    copyFileSync(
      job.planSource === 'staged' ? staged : this.#config.defaultPlan,
      join(folder, 'plan.md'),
    );
    job.signInBlock = await this.#signInBlock(job);
    if (this.#stopping) {
      this.#enter(job, 'queued');
      return 'again';
    }
    job.attempts.push(attempt);
    this.#enter(job, 'running');

    let named = false;
    const watch = setInterval(() => {
      try {
        attempt.runId ??= this.#qaren.findRun(folder, attempt.startedAt);
        if (!attempt.runId) return;
        attempt.appStarted = this.#qaren.facts(attempt.runId).appStarted;
        if (named && !attempt.appStarted) return;
        if (!named) this.#say(job, `run ${attempt.runId}`);
        named = true;
        this.#saveIfPossible();
        if (!attempt.appStarted) return;
        this.#unpause('device-busy');
      } catch (error) {
        // Both are looked up again when the run ends.
        this.#say(job, `the run cannot be read yet: ${messageOf(error)}`);
      }
      clearInterval(watch);
    }, RUN_ID_POLL_MS);
    try {
      const { timedOut } = await this.#qaren.pr(job.pr, job.head, folder, (child) => {
        this.#walk = child;
        // A stop that came after the check above found no child to end.
        if (this.#stopping) child.kill('SIGTERM');
      });
      return await this.#settle(job, attempt, timedOut);
    } finally {
      clearInterval(watch);
      this.#walk = null;
    }
  }

  // `qaren pr` replays sign-in from the pull request's own commit. A commit without the block is
  // still tested and reported, and its video stays private when a password field was on screen.
  // Recorded so that a report without video explains itself; never a reason not to run.
  async #signInBlock(job: Job): Promise<Job['signInBlock']> {
    const settings = textOf(this.#config.qarenConfig) ?? '';
    const slug = /^loginBlock:\s*['"]?([A-Za-z0-9][A-Za-z0-9_.-]*)/m.exec(settings)?.[1];
    if (!slug) return 'not-configured';
    const git = async (args: string[]) =>
      run('git', ['-C', this.#config.app, ...args], { env: await this.#environment() });
    const fetched = await git(['fetch', '--quiet', 'origin', `refs/pull/${job.pr}/head`]);
    if (fetched.code !== 0) return 'unknown';
    for (const extension of ['yaml', 'yml']) {
      const path = `${job.head}:./.qaren/actions/${slug}.${extension}`;
      if ((await git(['cat-file', '-e', path])).code === 0) return 'present';
    }
    return 'missing';
  }

  // Decides what an ended `qaren pr` means. Safe to repeat: a save that lands halfway still says
  // `running`, and the next try reads the same receipt and run again.
  async #settle(job: Job, attempt: Attempt, timedOut: boolean): Promise<Step> {
    const folder = this.#attemptFolder(job, attempt);
    const receipt = this.#qaren.receipt(folder, 'pr');
    const named = receipt && receipt.run_id !== 'none' ? receipt.run_id : null;
    const runId = named ?? attempt.runId ?? this.#qaren.findRun(folder, attempt.startedAt);

    attempt.runId = runId;
    attempt.refusal = timedOut
      ? { code: 'STATION_TIME_LIMIT', phase: 'time_limit' }
      : !receipt
        ? { code: 'RUN_INTERRUPTED', phase: 'interrupted' }
        : (receipt.failure ?? null) && {
            code: receipt.failure!.code,
            phase: receipt.failure!.phase,
          };
    const interrupted = wasCutOff(attempt);
    const left = runId && !(await this.#qaren.isCleaned(runId)) ? await this.#cleanUp(runId) : null;
    let facts: RunFacts | null;
    try {
      facts = runId ? this.#qaren.facts(runId) : null;
    } catch (error) {
      // Unread, a finished run would count as failed. The job stays here and looks at every poll.
      const detail = `run ${runId} cannot be read, make it readable: ${messageOf(error)}`;
      this.#pause('cleanup-unproven', detail, runId);
      return 'later';
    }

    attempt.cleanup = left ? 'unproven' : 'cleaned';
    attempt.appStarted ||= facts?.appStarted ?? false;
    if (facts?.walked) attempt.outcome = 'walked';
    else if (interrupted && this.#stopping) attempt.outcome = 'stopped';
    // The time limit is a failure of the run. Only a cut that the run did not cause is always repeated.
    else if (timedOut) attempt.outcome = 'refused';
    else if (interrupted) attempt.outcome = 'interrupted';
    else if (attempt.refusal?.code === 'DEVICE_BUSY') attempt.outcome = 'busy';
    else if (attempt.refusal?.code === SIGNED_OUT) attempt.outcome = 'signed-out';
    // Lost a moment later, it fails the fetch of the pull request under another code.
    else if (!runId && (await this.#signedOut())) attempt.outcome = 'signed-out';
    else attempt.outcome = 'refused';
    job.verdict = facts?.walked ? facts.verdict : null;
    this.#say(job, `attempt ${attempt.number} ${attempt.outcome}, cleanup ${attempt.cleanup}`);

    // A run gets its record only once it holds the simulator, which another driver can still refuse.
    if (runId && attempt.outcome !== 'busy') this.#unpause('device-busy');
    if (left) this.#pause('cleanup-unproven', left, runId);
    if (attempt.outcome === 'busy') job.busyPolls += 1;
    const next = afterAttempt(job, attempt);
    switch (next) {
      case 'report':
        this.#enter(job, 'reporting');
        return this.#report(job);
      case 'note':
        job.refusal = attempt.refusal ?? { code: 'UNKNOWN', phase: 'unknown' };
        job.moved = job.refusal.code === HEAD_MOVED;
        this.#enter(job, 'noting');
        return this.#note(job);
      case 'pause':
        this.#pause('device-busy', 'the simulator stayed busy for ten polls', null);
        this.#enter(job, 'queued');
        return 'later';
      default:
        this.#enter(job, 'queued');
        return next === 'retry' ? 'again' : 'later';
    }
  }

  // Null once `qaren cleanup` calls an ended run cleaned, otherwise what the pause says.
  async #cleanUp(runId: string): Promise<string | null> {
    const attempts = this.#store.state.jobs.flatMap((job) => job.attempts);
    const attempt = attempts.find((one) => one.runId === runId);
    let problem = attempt?.shutdown?.problem;
    // A run killed in its walk leaves its driver in the simulator, and cleanup then refuses the
    // device as busy until the simulator is down.
    if (attempt && owesShutdown(attempt)) {
      const { device } = attempt;
      // Without the run's lease, the simulator may be in somebody else's use.
      problem = device
        ? await this.#qaren.leaseProblem(runId, device)
        : 'an older version of the station started the run and did not save which one it is';
      if (device && !problem) {
        problem = await this.#shutDown(attempt, device);
        // Cleanup gives the lease back, and with it the right to try again.
        if (owesShutdown(attempt)) return `run ${runId} is not cleaned up yet: ${problem}`;
      }
    }
    if (await this.#qaren.cleanup(runId)) return null;
    const kept = problem ? `; its simulator may still be up: ${problem}` : '';
    return `qaren cleanup could not finish run ${runId}${kept}`;
  }

  async #shutDown(attempt: Attempt, device: string): Promise<string | null> {
    const tries = (attempt.shutdown?.tries ?? 0) + 1;
    const nth = `try ${tries} of ${SHUTDOWN_TRIES} of simctl shutdown`;
    // Counted before it starts: a station that is killed meanwhile gets no fresh set of tries.
    attempt.shutdown = { tries, problem: `the station was stopped before ${nth} answered` };
    this.#store.save();
    const { code, stderr } = await run('xcrun', ['simctl', 'shutdown', device], {
      env: await this.#environment(),
    });
    const problem = code === 0 ? null : `${nth} failed: ${stderr.trim()}`;
    attempt.shutdown = { tries, problem };
    this.#store.save();
    if (problem) this.#log(`run ${attempt.runId}: ${problem}`);
    return problem;
  }

  async #report(job: Job): Promise<Step> {
    const attempt = job.attempts.at(-1)!;
    const runId = attempt.runId!;
    const folder = this.#attemptFolder(job, attempt);
    const waits = this.#config.publishRetrySeconds;
    // One more when the sign-in is back, even if this was the last try. Only once for a run.
    const oneMore = () => {
      if (attempt.publishes === 0 || attempt.publishSignedOut) return;
      attempt.publishSignedOut = true;
      attempt.publishes = waits.length;
    };
    while (!this.#stopping) {
      // A publisher that died can leave its upload running; posting beside it would post twice.
      if (!(await this.#gone(['publish', runId])) || !(await this.#commentsGone(job))) {
        return 'later';
      }
      if (await this.#signedOut(oneMore)) return 'later';
      if (attempt.publishes > waits.length) {
        return this.#unpublished(job, attempt, 'PUBLISH_INTERRUPTED');
      }
      const found = await this.#github.read(job.pr);
      const posted = reportIn(found, job);
      // After the report, a new label asks for another run. Publishing again could take it off.
      if (posted && found.eventId && found.eventId !== job.eventId) {
        job.reportUrl = posted.url;
        this.#enter(job, 'done');
        return 'again';
      }
      this.#coverLabel(job, found);
      // Counted before it starts: a station that is killed meanwhile gets no fresh set of tries.
      attempt.publishes += 1;
      this.#store.save();
      const { timedOut } = await this.#qaren.publish(runId, folder, () => {});
      const receipt = this.#qaren.receipt(folder, 'publish');
      if (receipt?.result === 'published') {
        job.reportUrl = receipt.outcomes?.comment ?? null;
        // The CLI leaves the label on when a newer commit came. It does not count for that one.
        const label = receipt.outcomes?.label;
        const finished = job.reportUrl !== null && (label === 'removed' || label === 'absent');
        this.#enter(job, finished ? 'done' : 'noting');
        return finished ? 'again' : this.#note(job);
      }
      const code = timedOut
        ? 'STATION_TIME_LIMIT'
        : (receipt?.failure?.code ?? 'PUBLISH_INTERRUPTED');
      this.#say(job, `publish ${receipt?.result ?? 'gave no answer'}: ${code}`);
      if (timedOut) attempt.publishTimeouts += 1;
      this.#store.save();
      // The CLI says so only once the comment is posted; before that it is any failed publish.
      // Publishing the run again posts what is missing and nothing twice.
      const hadOneMore = attempt.publishSignedOut;
      if (!(await this.#signedOut(oneMore)) && code === SIGNED_OUT) oneMore();
      if (attempt.publishSignedOut && !hadOneMore) {
        this.#store.save();
        return 'later';
      }
      const wait = waits[attempt.publishes - 1];
      const spent = attempt.publishTimeouts >= MAX_ATTEMPTS;
      if (wait === undefined || spent || publishIsFinal(receipt?.result ?? 'failed', code)) {
        return this.#unpublished(job, attempt, code);
      }
      await this.#sleep(wait * 1000);
    }
    return 'later';
  }

  async #unpublished(job: Job, attempt: Attempt, code: string): Promise<Step> {
    attempt.outcome = 'refused';
    attempt.refusal = { code, phase: 'publish' };
    job.refusal = attempt.refusal;
    job.verdict = null;
    if (runIsSpoiled(code) && hasAttemptLeft(job)) return this.#runAgain(job, attempt.runId!, code);
    this.#enter(job, 'noting');
    return this.#note(job);
  }

  // For a run that can never be published. The app is tested once more.
  async #runAgain(job: Job, runId: string, code: string): Promise<Step> {
    // An earlier publish of this run may have posted before its record was spoiled.
    const posted = reportIn(await this.#github.read(job.pr), job);
    if (posted) {
      job.reportUrl = posted.url;
      this.#enter(job, 'noting');
      return this.#note(job);
    }
    const left = code === 'OWNERSHIP_UNPROVEN' ? await this.#cleanUp(runId) : null;
    if (left) {
      job.attempts.at(-1)!.cleanup = 'unproven';
      this.#pause('cleanup-unproven', left, runId);
    }
    this.#enter(job, 'queued');
    return 'again';
  }

  // A label added again while its commit was being tested is answered by that test. Saved before
  // anything is posted, so a restart can tell it from one that was added in reply.
  #coverLabel(job: Job, found: PullRequest): void {
    // Added again for a commit that came too late for the first label, it asks for that commit.
    if (job.moved) return;
    if (!found.eventId || found.eventId === job.eventId || found.head !== job.head) return;
    job.eventId = found.eventId;
    this.#store.save();
  }

  // Ends a job that still owes a comment or the removal of its label; a report that is already
  // posted is its comment. A failed first read is retried at every poll, because GitHub being away
  // says nothing about this job; what fails after it is retried a few times, then given up.
  async #note(job: Job): Promise<Step> {
    if (!(await this.#commentsGone(job))) return 'later';
    const before = await this.#github.read(job.pr);
    const report = job.reportUrl ?? reportIn(before, job)?.url;
    const marker = noteMarker(job);
    const note = before.ownComments.find((c) => c.body.startsWith(marker));
    // After the report or the note, a new label asks for another run.
    if (!report && !note) this.#coverLabel(job, before);
    try {
      if (report) job.reportUrl = report;
      else if (note) job.noteUrl = note.url;
      else {
        const body = job.fork
          ? forkBody(job)
          : job.moved
            ? movedBody(job)
            : noteBody(job, job.refusal!);
        job.noteUrl = await this.#github.comment(job.pr, join(this.#folder(job), 'note.md'), body);
      }
      this.#store.save();
      const after = await this.#github.read(job.pr);
      // A newer label event is a request of its own and keeps the label.
      if (after.eventId === job.eventId) await this.#github.removeLabel(job.pr);
      this.#enter(job, report ? 'done' : 'noted');
    } catch (error) {
      job.noteTries += 1;
      this.#say(job, `note failed: ${messageOf(error)}`);
      if (job.noteTries > this.#config.publishRetrySeconds.length) {
        this.#enter(job, report ? 'done' : 'abandoned');
      } else this.#store.save();
      return 'later';
    }
    return 'again';
  }

  // --- Pauses ---

  // True when a job may be tried. A pause outlives restarts.
  async #lift(): Promise<boolean> {
    const pause = this.#store.state.pause;
    switch (pause?.cause) {
      case 'cleanup-unproven': {
        // Not `status`: it repeats the saved phase, which a later cleanup that failed leaves at
        // `cleaned`.
        const left = await this.#cleanUp(pause.runId!);
        if (left) {
          this.#pause(pause.cause, left, pause.runId);
          return false;
        }
        this.#unpause(pause.cause);
        break;
      }
      case 'process-still-running':
        this.#unpause(pause.cause);
        break;
    }
    // Any other pause keeps its start until what failed is tried again and works.
    return true;
  }

  // Pauses while the sign-in is gone, and ends that pause when it is back.
  // What the loss changes is saved together with the pause, for a kill right after it.
  async #signedOut(lost?: () => void): Promise<boolean> {
    const problem = await this.#signIn.problem(await this.#environment());
    if (problem) lost?.();
    if (problem) this.#pause('preflight', problem, null);
    else this.#unpause('preflight');
    return problem !== null;
  }

  #pause(cause: PauseCause, detail: string, runId: string | null): void {
    const { state } = this.#store;
    // An unproven cleanup is owed until it is proven; nothing found later may hide it.
    if (state.pause?.cause === 'cleanup-unproven' && cause !== 'cleanup-unproven') return;
    if (state.pause?.cause === cause && state.pause.detail === detail) return;
    const since = state.pause?.cause === cause ? state.pause.since : now();
    if (state.pause && state.pause.cause !== cause) this.#oweNotes(state.pause);
    state.pause = { cause, detail, since, runId };
    this.#store.save();
    this.#log(`paused, ${cause}: ${detail}`);
  }

  #unpause(cause: PauseCause): void {
    const { state } = this.#store;
    if (state.pause?.cause !== cause) return;
    this.#oweNotes(state.pause);
    if (cause === 'device-busy') for (const job of state.jobs) job.busyPolls = 0;
    state.pause = null;
    this.#store.save();
    this.#log(`resumed after ${cause}`);
  }

  // A lost sign-in or network keeps the note from being posted for as long as the pause lasts.
  #oweNotes(pause: Pause): void {
    if (pause.cause !== 'preflight' || !pauseIsAnnounced(pause, Date.now(), this.#pollMs)) return;
    for (const job of this.#store.state.jobs) {
      if (job.stage === 'queued' && job.pauseNoted !== pause.since) job.pauseOwed = pause;
    }
  }

  // --- Waiting ---

  // Waits until no process on this Mac carries all the words. Past the grace the station says it is
  // paused, and the caller looks again later.
  async #gone(words: string[]): Promise<boolean> {
    const until = Date.now() + this.#config.stopGraceSeconds * 1000;
    const wanted = words.map((word) => word.toLowerCase());
    for (;;) {
      const lines = await commandLines(await this.#environment());
      if (!lines.some((line) => wanted.every((word) => line.toLowerCase().includes(word)))) {
        this.#unpause('process-still-running');
        return true;
      }
      if (this.#stopping) return false;
      if (Date.now() > until) {
        this.#pause('process-still-running', 'a process of an earlier run has not ended', null);
        return false;
      }
      await this.#sleep(GONE_POLL_MS);
    }
  }

  #commentsGone(job: Job): Promise<boolean> {
    return this.#gone([`pr comment ${job.pr} `, this.#config.repository]);
  }

  #sleep(ms: number): Promise<void> {
    return pause(ms, this.#stop.signal);
  }

  // --- Records ---

  #folder(job: Job): string {
    const folder = join(this.#config.state, 'jobs', job.id);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    return folder;
  }

  #attemptFolder(job: Job, attempt: Attempt): string {
    return join(this.#config.state, 'jobs', job.id, `attempt-${attempt.number}`);
  }

  // The stage is on disk before the work of that stage begins.
  #enter(job: Job, stage: Job['stage']): void {
    enter(job, stage, now());
    this.#store.save();
    this.#say(job, stage);
  }

  // For what is only told to people. The next save that matters writes it too.
  #saveIfPossible(): void {
    try {
      this.#store.save();
    } catch (error) {
      this.#log(`the state file cannot be written: ${messageOf(error)}`);
    }
  }

  #say(job: Job, what: string): void {
    this.#log(`#${job.pr} ${job.head.slice(0, 7)}: ${what}`);
  }
}

// Why the default plan cannot stand in for a missing one, or null.
export function defaultPlanProblem({ defaultPlan }: Config): string | null {
  const plan = textOf(defaultPlan);
  if (plan === null) return 'the default plan cannot be read';
  // The heading `qaren publish` prints in the report.
  const title = /^\s*#\s+(.*)$/m.exec(plan.replace(/<!--[^]*?(-->|$)/g, ''))?.[1] ?? '';
  return /\bdefault\b/i.test(title) ? null : 'the default plan must say default in its title';
}

const now = (): string => new Date().toISOString();

const reportIn = (pull: PullRequest, job: Job): Comment | undefined => {
  const marks = job.attempts.map((attempt) => `<!-- qaren-run: ${attempt.runId} `);
  return pull.ownComments.find(({ body }) => marks.some((mark) => body.startsWith(mark)));
};

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function textOf(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}
