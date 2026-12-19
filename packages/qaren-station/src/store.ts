import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isEnded, type Job, type Pause, type Request } from './domain.ts';

export const STATE_SCHEMA = 'qaren-station/1';
const KEEP_ENDED_MS = 30 * 24 * 60 * 60 * 1000;

export interface State {
  schema: typeof STATE_SCHEMA;
  repository: string;
  lastPollAt: string | null;
  lastPollError: string | null;
  // Null when the config has no webhook.
  webhook: { listening: boolean; lastCallAt: string | null; error: string | null } | null;
  pause: Pause | null;
  jobs: Job[];
}

export class Store {
  readonly path: string;
  readonly state: State;

  constructor(folder: string, repository: string) {
    mkdirSync(join(folder, 'jobs'), { recursive: true, mode: 0o700 });
    this.path = join(folder, 'station.json');
    this.state = readState(this.path) ?? {
      schema: STATE_SCHEMA,
      repository,
      lastPollAt: null,
      lastPollError: null,
      webhook: null,
      pause: null,
      jobs: [],
    };
    if (this.state.repository !== repository) {
      throw new Error(`${this.path} belongs to ${this.state.repository}; use another state folder`);
    }
  }

  save(): void {
    const next = `${this.path}.next`;
    const file = openSync(next, 'w', 0o600);
    try {
      writeFileSync(file, `${JSON.stringify(this.state, null, 2)}\n`);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(next, this.path);
    // The rename itself must survive a power loss: a later write may already be on GitHub.
    const folder = openSync(dirname(this.path), 'r');
    try {
      fsyncSync(folder);
    } finally {
      closeSync(folder);
    }
  }

  // An ended job is what stops its label from running again, so it stays while the label does.
  forgetOld(requests: Request[], now: number): void {
    const labelled = new Set(requests.map((request) => request.pr));
    this.state.jobs = this.state.jobs.filter(
      (job) =>
        !isEnded(job) || labelled.has(job.pr) || now - Date.parse(job.stageSince) < KEEP_ENDED_MS,
    );
  }
}

export function readState(path: string): State | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const state = JSON.parse(text) as State;
  if (state.schema !== STATE_SCHEMA) throw new Error(`${path} is not a ${STATE_SCHEMA} file`);
  return state;
}

// One station per state folder. The kernel drops the lock when the process dies, however it dies,
// so a restart never meets a stale one.
export function lockFolder(folder: string): () => void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(join(folder, 'station.lock'));
  try {
    database.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
  } catch {
    database.close();
    throw new Error(`another station is running with the state folder ${folder}`);
  }
  return () => database.close();
}
