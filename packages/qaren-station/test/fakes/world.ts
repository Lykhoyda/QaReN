import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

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
  // Its teardown gives the simulator back and then cannot remove its worktree.
  worktreeStuck?: boolean;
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

// Where a write to this path lands once every link is followed. The stand-ins get paths from the
// station under test, so one that leaves the test's own folder must stop them, not be written.
export function inside(root: string, path: string): string {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  // Followed by hand, because a link to nothing has no real path, and a write would create it.
  if (entry?.isSymbolicLink()) return inside(root, resolve(dirname(path), readlinkSync(path)));
  const real = entry ? realpathSync(path) : join(inside(root, dirname(path)), basename(path));
  const home = realpathSync(root);
  if (real !== home && !real.startsWith(home + sep)) throw new Error(`${path} is outside ${root}`);
  return real;
}

export const read = (root: string): FakeWorld =>
  JSON.parse(readFileSync(join(root, 'world.json'), 'utf8'));

export function write(root: string, world: FakeWorld): void {
  const next = inside(root, join(root, `world.${process.pid}`));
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
  appendFileSync(inside(root, join(root, 'events.log')), `${line}\n`);
