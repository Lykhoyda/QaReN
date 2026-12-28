import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

export interface FakePullRequest {
  number: number;
  head: string;
  // null: GitHub's answer leaves it out.
  fork?: boolean | null;
  open: boolean;
  label: boolean;
  events: { id: string; createdAt: string }[];
  // GitHub's own record of the branch, newest last.
  pushes: { after: string; timestamp: string }[];
  comments: { viewerDidAuthor: boolean; url: string; body: string }[];
}

// What one `qaren pr` run does. Without any field it passes.
export interface Behavior {
  // `finalize` is after the walk and before the result is final, `saved` after the last file.
  hold?: 'preflight' | 'build' | 'walk' | 'finalize' | 'saved';
  refuse?: { code: string; phase: string; detail?: string };
  // The failure comes after the app was launched; otherwise before.
  appStarted?: boolean;
  cleanupStuck?: boolean;
  // The run leaves a cut `run.json` behind.
  damaged?: boolean;
  verdict?: 'PASS' | 'FAIL';
  // A commit pushed while the run goes on.
  push?: string;
  // `lastRead`: GitHub answers one more question about the pull request, then no more.
  publishRefusal?: { result: 'refused' | 'failed'; code: string; lastRead?: boolean };
}

export interface FakeWorld {
  repository: string;
  pullRequests: FakePullRequest[];
  behaviors: Record<string, Behavior[]>;
  publishRefusals: NonNullable<Behavior['publishRefusal']>[];
  uploadMs: number;
  lookMs: number;
  cleanupMs: number;
  runs: number;
}

export const read = (root: string): FakeWorld =>
  JSON.parse(readFileSync(join(root, 'world.json'), 'utf8'));

export function write(root: string, world: FakeWorld): void {
  const next = join(root, `world.${process.pid}`);
  writeFileSync(next, JSON.stringify(world));
  renameSync(next, join(root, 'world.json'));
}

// Several processes change the world at once, and some of them are killed: the lock is held only
// for the few synchronous calls in here.
export function change(root: string, edit: (world: FakeWorld) => void): void {
  const lock = join(root, 'world.lock');
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  try {
    const world = read(root);
    edit(world);
    write(root, world);
  } finally {
    rmdirSync(lock);
  }
}

export function push(pr: FakePullRequest, commit: string, at = new Date().toISOString()): void {
  pr.head = commit;
  pr.pushes.push({ after: commit, timestamp: at });
}

export const note = (root: string, line: string): void =>
  appendFileSync(join(root, 'events.log'), `${line}\n`);
