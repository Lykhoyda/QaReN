// Reads the action corpus under `.qaren/actions` and publishes migrated action
// text together with its sidecar.

import {
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  realpathSync,
  readlinkSync,
} from 'node:fs';
import { execFileSync } from '../device-exec.js';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { type ReusableAction, type M7Metadata, parseM7Header } from './reusable-action.js';
import { loadOrInitSidecar, sidecarPathFor } from './sidecar-io.js';
import { atomicWriter } from './atomic-writer.js';
import { assertValidActionId, assertWithinDir } from './path-safety.js';
import {
  assertUnfollowedFileSnapshotUnchanged,
  createUnfollowedFileSnapshot,
  listUnfollowedDirectory,
  readUnfollowedFiles,
  readUnfollowedSnapshotFiles,
  selectExistingUnfollowedSnapshotFiles,
  type UnfollowedFileSnapshot,
} from './unfollowed-file.js';
import {
  buildMaestroFlow,
  collectRunFlowFileReferences,
  parseAndValidateFlow,
} from './maestro-validator.js';
import { mirrorToDb } from './action-state-store.js';

interface PathIdentity {
  dev: string;
  ino: string;
}

export type ReadableActionCorpus =
  | { status: 'absent' }
  | { status: 'refused'; reason: string }
  | {
      status: 'owned-directory';
      projectRoot: string;
      projectRootIdentity: PathIdentity;
      rnAgentDir: string;
      rnAgentIdentity: PathIdentity;
      actionsDir: string;
      identity: PathIdentity;
      actionsLink?: { path: string; identity: PathIdentity };
      actionsParent: string;
      actionsParentIdentity: PathIdentity;
    };

export interface ReadableActionOperationSnapshot {
  readonly operationId: string;
  readonly kind: 'owned-directory';
  readonly projectRoot: string;
  readonly projectRootIdentity: Readonly<PathIdentity>;
  readonly rnAgentDir: string;
  readonly rnAgentIdentity: Readonly<PathIdentity>;
  readonly actionsDir: string;
  readonly directory: string;
  readonly directoryIdentity: Readonly<PathIdentity>;
  readonly actionsLink?: { readonly path: string; readonly identity: Readonly<PathIdentity> };
  readonly actionsParent: string;
  readonly actionsParentIdentity: Readonly<PathIdentity>;
}

function identityOf(stat: { dev: bigint | number; ino: bigint | number }): PathIdentity {
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

function lstatIdentityIfPresent(path: string) {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function canonical(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function directoryIdentityUnchanged(path: string, expected: Readonly<PathIdentity>): boolean {
  const current = lstatIdentityIfPresent(path);
  return Boolean(
    current &&
    !current.isSymbolicLink() &&
    current.isDirectory() &&
    String(current.dev) === expected.dev &&
    String(current.ino) === expected.ino,
  );
}

function openUnfollowedDirectory(path: string, expected: PathIdentity): boolean {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  } catch {
    return false;
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    return (
      opened.isDirectory() &&
      String(opened.dev) === expected.dev &&
      String(opened.ino) === expected.ino
    );
  } finally {
    closeSync(fd);
  }
}

function refuseReplacedActions(actionsDir: string): Error {
  return new Error(`Refusing replaced learned-action corpus symlink at ${actionsDir}.`);
}

// 'own-checkout' is a pull request run. Its worktree is a linked worktree too, but its blocks belong to the pull request,
// so the main-copy link is not for it.
export type CorpusScope = 'main-copy-link' | 'own-checkout';

function corpusSymlinkRefusal(path: string, cause = 'unsupported symlink'): Error {
  return new Error(
    `Refusing learned-action corpus symlink at ${path}: ${cause}. Use a real directory, or link .qaren/actions directly to this repository main copy's actions directory.`,
  );
}

function ownCheckoutRefusal(path: string): Error {
  return new Error(
    `Refusing the saved blocks at ${path}: the path is a link or leads through one, and a pull request run uses only a real .qaren/actions directory in its own worktree.`,
  );
}

function trackedLinkRefusal(path: string): Error {
  return new Error(
    `Refusing the saved blocks at ${path}: Git tracks this link, so it belongs to the checked-out branch. Use a real .qaren/actions directory; to share blocks with the main copy, see Saved blocks in the QaReN CLI README.`,
  );
}

function linkedCorpusTarget(projectRoot: string, actionsDir: string, scope: CorpusScope): string {
  if (scope === 'own-checkout') throw ownCheckoutRefusal(actionsDir);
  return mainCopyActionsTarget(projectRoot, actionsDir);
}

function mainCopyActionsTarget(projectRoot: string, actionsDir: string): string {
  let expected: string | undefined;
  let tracked = false;
  try {
    const env = { ...process.env };
    for (const key of [
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_COMMON_DIR',
      'GIT_INDEX_FILE',
      'GIT_LITERAL_PATHSPECS',
      'GIT_NOGLOB_PATHSPECS',
    ])
      delete env[key];
    // QaReN asks Git about checkouts only, never about a bare repository.
    const git = (root: string, args: string[]) =>
      execFileSync('git', ['-c', 'safe.bareRepository=explicit', '-C', root, ...args], {
        encoding: 'utf8',
        timeout: 2_000,
        maxBuffer: 65_536,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      }).replace(/\n$/, '');
    const gitPath = (root: string, flag: string) =>
      realpathSync(git(root, ['rev-parse', '--path-format=absolute', flag]));
    // Asked in .qaren, not in the app folder: the index read below must be the one of the repository that holds the
    // link. A .qaren folder that is a repository of its own fails the path check.
    const worktree = gitPath(dirname(actionsDir), '--show-toplevel');
    const common = gitPath(projectRoot, '--git-common-dir');
    const mainRecord = git(projectRoot, ['worktree', 'list', '--porcelain', '-z']).split('\0\0')[0];
    const mainField = mainRecord.split('\0')[0];
    if (!mainField.startsWith('worktree ') || mainRecord.split('\0').includes('bare'))
      throw new Error();
    const main = realpathSync(mainField.slice('worktree '.length));
    if (
      main === worktree ||
      gitPath(main, '--show-toplevel') !== main ||
      gitPath(main, '--git-common-dir') !== common
    )
      throw new Error();
    const appRelative = relative(worktree, projectRoot);
    if (isAbsolute(appRelative) || appRelative === '..' || appRelative.startsWith(`..${sep}`))
      throw new Error();
    expected = join(main, appRelative, '.qaren', 'actions');
    const target = resolve(dirname(actionsDir), readlinkSync(actionsDir));
    const stat = lstatIdentityIfPresent(target);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory() || canonical(target) !== expected)
      throw new Error();
    // By file identity, not by name: a name in another letter case is the same link on some file systems. There one
    // non-ASCII letter also counts as an s, so the query ends in action* and not in actions.
    const link = identityOf(lstatSync(actionsDir, { bigint: true }));
    tracked = git(worktree, ['ls-files', '-s', '-z', '--', ':(top,icase,glob)**/.qaren/action*'])
      .split('\0')
      .some((entry) => {
        if (!entry.startsWith('120000 ')) return false;
        try {
          const found = lstatSync(join(worktree, entry.slice(entry.indexOf('\t') + 1)), {
            bigint: true,
          });
          return String(found.dev) === link.dev && String(found.ino) === link.ino;
        } catch (error) {
          if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
            return false;
          throw error;
        }
      });
    if (tracked) throw new Error();
    return expected;
  } catch {
    if (tracked) throw trackedLinkRefusal(actionsDir);
    let missingMain = false;
    try {
      const target = resolve(dirname(actionsDir), readlinkSync(actionsDir));
      missingMain = Boolean(
        expected &&
        basename(target) === basename(expected) &&
        canonical(dirname(target)) === dirname(expected) &&
        !lstatIdentityIfPresent(target),
      );
    } catch {
      /* The link may have been replaced during Git inspection. */
    }
    throw corpusSymlinkRefusal(
      actionsDir,
      missingMain
        ? 'the main copy has no actions directory yet'
        : 'could not verify a direct link to this repository main copy at the same app-relative path',
    );
  }
}

export function resolveReadableActionCorpus(
  projectRoot: string,
  scope: CorpusScope = 'main-copy-link',
): ReadableActionCorpus {
  const root = canonical(projectRoot) ?? resolve(projectRoot);
  if (scope === 'own-checkout' && root !== projectRoot)
    return { status: 'refused', reason: ownCheckoutRefusal(projectRoot).message };
  const rootStat = lstatIdentityIfPresent(root);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory())
    return { status: 'absent' };
  const rnAgentDir = join(root, '.qaren');
  let actionsDir = join(rnAgentDir, 'actions');
  const rnAgentStat = lstatIdentityIfPresent(rnAgentDir);
  if (!rnAgentStat) return { status: 'absent' };
  const refuse = (path: string): ReadableActionCorpus => ({
    status: 'refused',
    reason: (scope === 'own-checkout' ? ownCheckoutRefusal(path) : corpusSymlinkRefusal(path))
      .message,
  });
  if (rnAgentStat.isSymbolicLink() || !rnAgentStat.isDirectory()) return refuse(rnAgentDir);
  const rnAgentIdentity = identityOf(rnAgentStat);
  if (!openUnfollowedDirectory(rnAgentDir, rnAgentIdentity)) return refuse(rnAgentDir);
  let actionsStat = lstatIdentityIfPresent(actionsDir);
  if (!directoryIdentityUnchanged(rnAgentDir, rnAgentIdentity)) return refuse(rnAgentDir);
  if (!actionsStat) return { status: 'absent' };
  let actionsLink: { path: string; identity: PathIdentity } | undefined;
  if (actionsStat.isSymbolicLink()) {
    actionsLink = { path: actionsDir, identity: identityOf(actionsStat) };
    try {
      actionsDir = linkedCorpusTarget(root, actionsDir, scope);
      actionsStat = lstatIdentityIfPresent(actionsDir);
    } catch (error) {
      return { status: 'refused', reason: (error as Error).message };
    }
    if (!actionsStat || actionsStat.isSymbolicLink()) return refuse(actionsDir);
  }
  if (!actionsStat.isDirectory()) return { status: 'absent' };
  const identity = identityOf(actionsStat);
  if (!openUnfollowedDirectory(actionsDir, identity)) return refuse(actionsDir);
  const actionsParent = dirname(actionsDir);
  const parentStat = lstatIdentityIfPresent(actionsParent);
  if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory())
    return refuse(actionsParent);
  return {
    status: 'owned-directory',
    projectRoot: root,
    projectRootIdentity: identityOf(rootStat),
    rnAgentDir,
    rnAgentIdentity,
    actionsDir,
    identity,
    actionsLink,
    actionsParent,
    actionsParentIdentity: identityOf(parentStat),
  };
}

function readableActionsSnapshot(
  corpus: ReadableActionCorpus,
): { directory: string; identity: PathIdentity } | null {
  if (corpus.status !== 'owned-directory') return null;
  return { directory: corpus.actionsDir, identity: corpus.identity };
}

let readableActionOperationSequence = 0;

function captureReadableActionOperationSnapshot(
  corpus: ReadableActionCorpus,
): ReadableActionOperationSnapshot | null {
  if (corpus.status !== 'owned-directory') return null;
  if (
    !directoryIdentityUnchanged(corpus.projectRoot, corpus.projectRootIdentity) ||
    !directoryIdentityUnchanged(corpus.rnAgentDir, corpus.rnAgentIdentity)
  ) {
    throw refuseReplacedActions(corpus.actionsDir);
  }
  return Object.freeze({
    operationId: `${process.pid}:${++readableActionOperationSequence}`,
    kind: corpus.status,
    projectRoot: corpus.projectRoot,
    projectRootIdentity: Object.freeze({ ...corpus.projectRootIdentity }),
    rnAgentDir: corpus.rnAgentDir,
    rnAgentIdentity: Object.freeze({ ...corpus.rnAgentIdentity }),
    actionsDir: corpus.actionsDir,
    directory: corpus.actionsDir,
    directoryIdentity: Object.freeze({ ...corpus.identity }),
    actionsLink:
      corpus.actionsLink &&
      Object.freeze({
        path: corpus.actionsLink.path,
        identity: Object.freeze({ ...corpus.actionsLink.identity }),
      }),
    actionsParent: corpus.actionsParent,
    actionsParentIdentity: Object.freeze({ ...corpus.actionsParentIdentity }),
  });
}

export function assertReadableActionOperationUnchanged(
  snapshot: ReadableActionOperationSnapshot,
): void {
  const unchanged =
    canonical(snapshot.projectRoot) === snapshot.projectRoot &&
    directoryIdentityUnchanged(snapshot.projectRoot, snapshot.projectRootIdentity) &&
    directoryIdentityUnchanged(snapshot.rnAgentDir, snapshot.rnAgentIdentity) &&
    directoryIdentityUnchanged(snapshot.actionsDir, snapshot.directoryIdentity) &&
    directoryIdentityUnchanged(snapshot.actionsParent, snapshot.actionsParentIdentity) &&
    canonical(snapshot.actionsParent) === snapshot.actionsParent &&
    canonical(snapshot.actionsDir) === snapshot.directory &&
    (!snapshot.actionsLink ||
      linkIdentityUnchanged(
        snapshot.actionsLink.path,
        snapshot.actionsLink.identity,
        snapshot.directory,
      ));
  if (!unchanged) throw refuseReplacedActions(snapshot.actionsDir);
}

// Validate the action ID before resolving the owned corpus to prevent path traversal.
export function actionPathFor(
  projectRoot: string,
  actionId: string,
  scope: CorpusScope = 'main-copy-link',
): string {
  assertValidActionId(actionId, 'actionPathFor');
  const actionsDir = ownedActionsDirectory(projectRoot, scope);
  const fileName = `${actionId}.yaml`;
  assertWithinDir(fileName, actionsDir);
  return join(actionsDir, fileName);
}

export function assertOwnedActionCorpus(projectRoot: string): void {
  ownedActionsDirectory(projectRoot);
}

function ownedActionsDirectory(projectRoot: string, scope: CorpusScope = 'main-copy-link'): string {
  if (scope === 'own-checkout' && canonical(projectRoot) !== projectRoot)
    throw ownCheckoutRefusal(projectRoot);
  for (const path of [join(projectRoot, '.qaren'), join(projectRoot, '.qaren', 'actions')]) {
    const stat = lstatIfPresent(path);
    if (stat?.isSymbolicLink()) {
      if (basename(path) === 'actions')
        return linkedCorpusTarget(canonical(projectRoot) ?? resolve(projectRoot), path, scope);
      throw scope === 'own-checkout' ? ownCheckoutRefusal(path) : corpusSymlinkRefusal(path);
    }
  }
  return join(projectRoot, '.qaren', 'actions');
}

function linkIdentityUnchanged(
  path: string,
  expected: Readonly<PathIdentity>,
  target: string,
): boolean {
  const current = lstatIdentityIfPresent(path);
  return Boolean(
    current?.isSymbolicLink() &&
    String(current.dev) === expected.dev &&
    String(current.ino) === expected.ino &&
    canonical(path) === target,
  );
}

export function assertReadableActionLoadContextStable(context: ReadableActionLoadContext): void {
  assertReadableActionOperationUnchanged(context.operation);
  assertUnfollowedFileSnapshotUnchanged(context.fileSnapshot);
}

function lstatIfPresent(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function actionFileExists(path: string): boolean {
  const stat = lstatIfPresent(path);
  if (!stat) return false;
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing inherited action symlink at ${path}.`);
  }
  return true;
}

interface OwnedActionPathEntry {
  path: string;
  dev: number;
  ino: number;
  kind: 'directory' | 'file' | 'link';
  target?: string;
}

export function captureOwnedActionPathIdentity(
  projectRoot: string,
  filePath?: string,
  scope: CorpusScope = 'main-copy-link',
): OwnedActionPathEntry[] {
  const actionsDir = ownedActionsDirectory(projectRoot, scope);
  const linked = lstatSync(join(projectRoot, '.qaren', 'actions')).isSymbolicLink();
  // An own-checkout directory also keeps its canonical path, so a link swapped in above it is refused too.
  const pinned = linked || scope === 'own-checkout';
  const qarenDir = join(projectRoot, '.qaren');
  const paths: Array<{ path: string; kind: OwnedActionPathEntry['kind']; target?: string }> = [
    {
      path: qarenDir,
      kind: 'directory',
      ...(scope === 'own-checkout' ? { target: qarenDir } : {}),
    },
    ...(linked
      ? [
          {
            path: join(projectRoot, '.qaren', 'actions'),
            kind: 'link' as const,
            target: actionsDir,
          },
          { path: dirname(actionsDir), kind: 'directory' as const, target: dirname(actionsDir) },
        ]
      : []),
    { path: actionsDir, kind: 'directory', ...(pinned ? { target: actionsDir } : {}) },
  ];
  if (filePath) paths.push({ path: filePath, kind: 'file' });
  return paths.map(({ path, kind, target }) => {
    const stat = lstatSync(path);
    const valid =
      kind === 'link'
        ? stat.isSymbolicLink() && canonical(path) === target
        : !stat.isSymbolicLink() &&
          (!target || canonical(path) === target) &&
          (kind === 'directory' ? stat.isDirectory() : stat.isFile());
    if (!valid) throw new Error(`Refusing changed learned-action path at ${path}.`);
    return { path, kind, target, dev: stat.dev, ino: stat.ino };
  });
}

export function ownedActionPathIdentityMatches(entries: readonly OwnedActionPathEntry[]): boolean {
  try {
    return entries.every((entry) => {
      if (entry.kind === 'link')
        return linkIdentityUnchanged(
          entry.path,
          { dev: String(entry.dev), ino: String(entry.ino) },
          entry.target!,
        );
      const stat = lstatSync(entry.path);
      return (
        !stat.isSymbolicLink() &&
        (!entry.target || canonical(entry.path) === entry.target) &&
        stat.dev === entry.dev &&
        stat.ino === entry.ino &&
        (entry.kind === 'directory' ? stat.isDirectory() : stat.isFile())
      );
    });
  } catch {
    return false;
  }
}

export function captureOwnedActionWriteContext(
  projectRoot: string,
  actionId: string,
  scope: CorpusScope = 'main-copy-link',
) {
  const filePath = actionPathFor(projectRoot, actionId, scope);
  mkdirSync(dirname(filePath), { recursive: true });
  const identity = captureOwnedActionPathIdentity(projectRoot, undefined, scope);
  if (
    !identity.some((entry) => entry.kind === 'directory' && entry.path === dirname(filePath)) ||
    !ownedActionPathIdentityMatches(identity)
  )
    throw new Error(`Action ${actionId} changed before the write.`);
  return { filePath, identity };
}

type AcceptedReadableActionCorpus = Extract<ReadableActionCorpus, { status: 'owned-directory' }>;

export type ReadableActionSnapshot = NonNullable<ReturnType<typeof readableActionsSnapshot>>;

export interface ReadableActionLoadContext {
  projectRoot: string;
  corpus: AcceptedReadableActionCorpus;
  snapshot: ReadableActionSnapshot;
  operation: ReadableActionOperationSnapshot;
  files: readonly string[];
  fileContents: ReadonlyMap<string, string>;
  fileSnapshot: UnfollowedFileSnapshot;
}

export interface ReadableActionLoadDependencies {
  actionId?: string;
  includeRunFlowFiles?: boolean;
  readFiles?: typeof readUnfollowedFiles;
  scope?: CorpusScope;
}

function referencedActionPath(parentFile: string, reference: string): string | null {
  if (
    isAbsolute(reference) ||
    reference.split(/[\\/]/).includes('..') ||
    !/\.ya?ml$/i.test(reference)
  ) {
    return null;
  }
  const child = join(dirname(parentFile), reference);
  if (child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) return null;
  return child;
}

function prefetchRunFlowFiles(
  initial: ReadonlyMap<string, string>,
  readFiles: typeof readUnfollowedFiles,
  fileSnapshot: UnfollowedFileSnapshot,
): ReadonlyMap<string, string> {
  const fileContents = new Map(initial);
  let frontier = [...fileContents.entries()];
  for (let depth = 0; depth < 5 && frontier.length > 0; depth += 1) {
    const pending = new Set<string>();
    for (const [parentFile, text] of frontier) {
      for (const reference of collectRunFlowFileReferences(text)) {
        const child = referencedActionPath(parentFile, reference);
        if (child && !fileContents.has(child)) pending.add(child);
      }
    }
    const paths = selectExistingUnfollowedSnapshotFiles(fileSnapshot, [...pending].sort());
    if (paths.length === 0) break;
    const contents = readUnfollowedSnapshotFiles(fileSnapshot, paths, readFiles);
    frontier = [];
    paths.forEach((path, index) => {
      const text = contents[index]!;
      fileContents.set(path, text);
      frontier.push([path, text]);
    });
  }
  return fileContents;
}

export function openReadableActionLoadContext(
  projectRoot: string,
  dependencies: ReadableActionLoadDependencies = {},
): ReadableActionLoadContext | null {
  const corpus = resolveReadableActionCorpus(projectRoot, dependencies.scope);
  if (corpus.status === 'refused') throw new Error(corpus.reason);
  if (corpus.status !== 'owned-directory') return null;
  const snapshot = readableActionsSnapshot(corpus);
  const operation = captureReadableActionOperationSnapshot(corpus);
  if (!snapshot || !operation) return null;
  const files = listUnfollowedDirectory(snapshot.directory, snapshot.identity);
  const requestedFiles = dependencies.actionId
    ? [`${dependencies.actionId}.yaml`, `${dependencies.actionId}.yml`]
    : files;
  const readableFiles = requestedFiles.filter(
    (file) => /\.ya?ml$/.test(file) && files.includes(file),
  );
  const readFiles = dependencies.readFiles ?? readUnfollowedFiles;
  const fileSnapshot = createUnfollowedFileSnapshot(snapshot.directory, snapshot.identity);
  const contents = readUnfollowedSnapshotFiles(fileSnapshot, readableFiles, readFiles);
  const fileContents = new Map<string, string>();
  readableFiles.forEach((file, index) => {
    fileContents.set(file, contents[index]!);
  });
  const completeFileContents = dependencies.includeRunFlowFiles
    ? prefetchRunFlowFiles(fileContents, readFiles, fileSnapshot)
    : fileContents;
  assertReadableActionOperationUnchanged(operation);
  assertUnfollowedFileSnapshotUnchanged(fileSnapshot);
  return {
    projectRoot,
    corpus,
    snapshot,
    operation,
    files,
    fileContents: completeFileContents,
    fileSnapshot,
  };
}

function actionTextFromContext(context: ReadableActionLoadContext, fileName: string): string {
  const text = context.fileContents.get(fileName);
  if (text !== undefined) return text;
  throw new Error(
    `Refusing inherited action symlink at ${context.snapshot.directory}/${fileName}.`,
  );
}

function resolveActionFileNameFromContext(
  actionId: string,
  context: ReadableActionLoadContext,
): string | null {
  const fileName = `${actionId}.yaml`;
  assertWithinDir(fileName, context.corpus.actionsDir);
  assertWithinDir(fileName, context.snapshot.directory);
  const yamlExists = context.files.includes(fileName);
  const ymlFileName = fileName.replace(/\.yaml$/, '.yml');
  const ymlExists = context.files.includes(ymlFileName);
  if (yamlExists && ymlExists) {
    throw new Error(
      `Action ${actionId} is ambiguous because both ${actionId}.yaml and ${actionId}.yml exist; keep exactly one file before replay.`,
    );
  }
  if (yamlExists) return fileName;
  if (ymlExists) return ymlFileName;
  return null;
}

export function resolveActionPath(
  projectRoot: string,
  actionId: string,
  scope?: CorpusScope,
): string | null {
  assertValidActionId(actionId, 'resolveActionPath');
  const context = openReadableActionLoadContext(projectRoot, {
    actionId,
    includeRunFlowFiles: false,
    scope,
  });
  if (!context) return null;
  const fileName = resolveActionFileNameFromContext(actionId, context);
  if (!fileName) return null;
  actionTextFromContext(context, fileName);
  assertReadableActionLoadContextStable(context);
  return join(context.corpus.actionsDir, fileName);
}

/**
 * Split a YAML file into (top-section before `---`, header comments
 * sitting above the first non-`#` content, body that follows). The header
 * is what M7 metadata lives in.
 *
 * Format assumption (mirrors workspace test-app convention):
 *   appId: com.foo.app
 *   ---
 *   # id: ...
 *   # intent: ...
 *   # status: ...
 *   - launchApp
 *   - tapOn:
 *       id: "fab-create-task"
 *
 * The split returns `{ topSection, headerLines, bodyLines }` so callers
 * can reassemble the YAML preserving the structure.
 *
 * Pure function — exported for unit tests.
 */
export function splitYaml(text: string): {
  topSection: string; // everything BEFORE the `---` separator (e.g. "appId: ...")
  headerLines: string[]; // M7 comment lines AFTER the separator (above the body)
  bodyLines: string[]; // the actual Maestro steps
} {
  const allLines = text.split('\n');
  let separatorIdx = -1;
  for (let i = 0; i < allLines.length; i++) {
    if (allLines[i].trim() === '---') {
      separatorIdx = i;
      break;
    }
  }
  // No separator → treat the entire text as body, no top section, parse
  // header out of leading `#` lines if present.
  //
  // Issue #102 A1: prior implementation flipped `inBody=true` on the
  // first blank line BEFORE any header had been seen, so a YAML with a
  // leading blank line followed by `# id: foo` would put the header in
  // bodyLines (round-trip then duplicated the header on save). Fix:
  // treat leading blank lines as a "leading-blanks" zone that doesn't
  // flip inBody — the body proper starts at the first non-blank,
  // non-comment line.
  if (separatorIdx === -1) {
    const headerLines: string[] = [];
    const bodyLines: string[] = [];
    let inBody = false;
    let seenAnyContent = false;
    for (const line of allLines) {
      if (!inBody && !seenAnyContent && line.trim() === '') {
        // Leading blank — skip; don't add to either bucket. Preserves
        // exact round-trip for files that start with blank lines.
        continue;
      }
      if (!inBody && line.startsWith('#')) {
        seenAnyContent = true;
        headerLines.push(line);
      } else if (!inBody && line.trim() === '' && headerLines.length > 0) {
        // First blank after the header — flip to body and capture this
        // blank as the header/body separator.
        inBody = true;
        bodyLines.push(line);
      } else {
        seenAnyContent = true;
        inBody = true;
        bodyLines.push(line);
      }
    }
    return { topSection: '', headerLines, bodyLines };
  }
  const topSection = allLines.slice(0, separatorIdx).join('\n');
  const afterSep = allLines.slice(separatorIdx + 1);
  // Header = leading `#` comment block (allowing blank lines within); body
  // = everything from the first non-comment, non-blank line onward.
  const headerLines: string[] = [];
  const bodyLines: string[] = [];
  let stillHeader = true;
  for (const line of afterSep) {
    if (stillHeader && (line.startsWith('#') || line.trim() === '')) {
      headerLines.push(line);
    } else {
      stillHeader = false;
      bodyLines.push(line);
    }
  }
  return { topSection, headerLines, bodyLines };
}

/**
 * Reassemble a YAML file from its parts. Inverse of splitYaml.
 */
export function joinYaml(parts: {
  topSection: string;
  headerLines: string[];
  bodyLines: string[];
}): string {
  const out: string[] = [];
  if (parts.topSection) {
    out.push(parts.topSection);
    out.push('---');
  }
  for (const h of parts.headerLines) out.push(h);
  for (const b of parts.bodyLines) out.push(b);
  return out.join('\n');
}

export type ActionReplaySnapshot =
  | {
      ok: true;
      yamlText: string;
      cdpYaml: string;
      commands: unknown[];
      appId: string | undefined;
    }
  | { ok: false; error: string };

export interface CapturedActionReplay {
  filePath: string;
  yamlText: string;
  metadata: M7Metadata | null;
  replay: ActionReplaySnapshot;
}

export function captureActionFromContext(
  context: ReadableActionLoadContext,
  actionId: string,
): CapturedActionReplay | null {
  assertValidActionId(actionId, 'captureActionFromContext');
  assertReadableActionLoadContextStable(context);
  const fileName = resolveActionFileNameFromContext(actionId, context);
  if (!fileName) return null;
  const { corpus, snapshot } = context;
  const filePath = join(corpus.actionsDir, fileName);
  const text = actionTextFromContext(context, fileName);
  const metadata = parseM7Header(text, actionId);
  if (metadata) assertActionMetadataIdentity(filePath, metadata);
  let replay: ActionReplaySnapshot;
  try {
    const parsed = parseAndValidateFlow(text, {
      flowDir: snapshot.directory,
      flowRoot: snapshot.directory,
      readFileFn: (path) => {
        const child = relative(snapshot.directory, path);
        if (child === '' || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) {
          throw new Error(`Refusing action flow outside ${snapshot.directory}.`);
        }
        const text = context.fileContents.get(child);
        if (text === undefined) {
          throw new Error(`Refusing inherited action symlink at ${snapshot.directory}/${child}.`);
        }
        return text;
      },
      realpathFn: (path) => resolve(path),
    });
    replay = {
      ok: true,
      yamlText: buildMaestroFlow(parsed.appId ? { appId: parsed.appId } : {}, parsed.commands),
      cdpYaml: buildMaestroFlow({}, parsed.commands),
      commands: parsed.commands,
      appId: parsed.appId,
    };
  } catch (err) {
    replay = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  assertReadableActionLoadContextStable(context);
  return { filePath, yamlText: text, metadata, replay };
}

export interface ActionMigrationBaseline {
  yamlText: string;
  state: ReusableAction['state'];
  sidecarExisted: boolean;
}

interface MigrationPathEntry {
  path: string;
  dev: number;
  ino: number;
  kind: 'directory' | 'file';
}

const migrationPathIdentities = new WeakMap<ActionMigrationBaseline, MigrationPathEntry[]>();

function migrationConflict(filePath: string): Error {
  return new Error(`Action changed during migration: ${filePath}. Re-run migration.`);
}

function migrationBaselineMatches(filePath: string, baseline: ActionMigrationBaseline): boolean {
  const pathIdentity = migrationPathIdentities.get(baseline);
  if (!pathIdentity || !migrationPathIdentityMatches(pathIdentity)) return false;
  if (!migrationYamlBaselineMatches(filePath, baseline)) return false;
  const sidecarPath = sidecarPathFor(filePath);
  const sidecarExists = existsSync(sidecarPath);
  if (sidecarExists !== baseline.sidecarExisted) return false;
  return !sidecarExists || runtimeSidecarMatches(sidecarPath, baseline.state);
}

function captureMigrationPathIdentity(filePath: string): MigrationPathEntry[] {
  const actionsDir = dirname(filePath);
  const rnAgentDir = dirname(actionsDir);
  return [
    { path: rnAgentDir, kind: 'directory' as const },
    { path: actionsDir, kind: 'directory' as const },
    { path: filePath, kind: 'file' as const },
  ].map(({ path, kind }) => {
    const stat = lstatSync(path);
    const valid =
      !stat.isSymbolicLink() && (kind === 'directory' ? stat.isDirectory() : stat.isFile());
    if (!valid) throw new Error(`Refusing changed learned-action path at ${path}.`);
    return { path, kind, dev: stat.dev, ino: stat.ino };
  });
}

function migrationPathIdentityMatches(entries: readonly MigrationPathEntry[]): boolean {
  try {
    return entries.every((entry) => {
      const stat = lstatSync(entry.path);
      return (
        !stat.isSymbolicLink() &&
        stat.dev === entry.dev &&
        stat.ino === entry.ino &&
        (entry.kind === 'directory' ? stat.isDirectory() : stat.isFile())
      );
    });
  } catch {
    return false;
  }
}

function migrationYamlBaselineMatches(
  filePath: string,
  baseline: ActionMigrationBaseline,
): boolean {
  try {
    return readFileSync(filePath, 'utf8') === baseline.yamlText;
  } catch {
    return false;
  }
}

function migrationYamlPublicationMatches(
  filePath: string,
  baseline: ActionMigrationBaseline,
): boolean {
  const pathIdentity = migrationPathIdentities.get(baseline);
  return Boolean(
    pathIdentity &&
    migrationPathIdentityMatches(pathIdentity) &&
    migrationYamlBaselineMatches(filePath, baseline),
  );
}

export function loadActionMigrationBaseline(filePath: string): ActionMigrationBaseline {
  assertWritableActionFile(filePath);
  const pathIdentity = captureMigrationPathIdentity(filePath);
  const yamlText = readFileSync(filePath, 'utf8');
  const sidecarExisted = existsSync(sidecarPathFor(filePath));
  const state = loadOrInitSidecar(filePath);
  const baseline = { yamlText, state, sidecarExisted };
  migrationPathIdentities.set(baseline, pathIdentity);
  if (!migrationBaselineMatches(filePath, baseline)) throw migrationConflict(filePath);
  return baseline;
}

export function commitMigratedActionText(
  filePath: string,
  baseline: ActionMigrationBaseline,
  yamlText: string,
): { filePath: string; sidecarPath: string } {
  assertWritableActionFile(filePath);
  const sidecarPath = sidecarPathFor(filePath);
  const result = atomicWriter.pairWriteConditional(
    filePath,
    yamlText,
    sidecarPath,
    baseline.state,
    () => migrationBaselineMatches(filePath, baseline),
    () => migrationYamlPublicationMatches(filePath, baseline),
    baseline.yamlText,
  );
  if (!result) throw migrationConflict(filePath);
  const nextState = { ...baseline.state, lastSeenMtimeMs: result.finalMtimeMs };
  const metadata = parseM7Header(yamlText, basename(filePath).replace(/\.ya?ml$/i, ''));
  mirrorToDb({
    yamlFilePath: filePath,
    state: nextState,
    meta: {
      appId: metadata?.appId,
      status: metadata?.status,
      path: filePath,
    },
  });
  return { filePath, sidecarPath };
}

function canonicalRuntimeJson(state: unknown): string {
  return JSON.stringify(state, (_key, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((k) => [k, record[k]]),
      );
    }
    return value as unknown;
  });
}

/**
 * Compare the on-disk sidecar against the loaded baseline using the same
 * normalization `loadOrInitSidecar` applies, so a legacy sidecar missing
 * `lastSeenMtimeMs` (re-seeded on load) is not read as an external write.
 */
function runtimeSidecarMatches(sidecarPath: string, expected: ReusableAction['state']): boolean {
  let onDisk: ReusableAction['state'];
  try {
    onDisk = JSON.parse(readFileSync(sidecarPath, 'utf8')) as ReusableAction['state'];
  } catch {
    return false;
  }
  const normalized =
    typeof onDisk?.lastSeenMtimeMs === 'number'
      ? onDisk
      : { ...onDisk, lastSeenMtimeMs: expected.lastSeenMtimeMs };
  return canonicalRuntimeJson(normalized) === canonicalRuntimeJson(expected);
}

function assertWritableActionFile(filePath: string): void {
  const actionsDir = dirname(filePath);
  const rnAgentDir = dirname(actionsDir);
  if (basename(actionsDir) !== 'actions' || basename(rnAgentDir) !== '.qaren') {
    throw new Error(
      `Refusing action mutation outside an owned learned-action corpus: ${filePath}.`,
    );
  }
  assertOwnedActionCorpus(dirname(rnAgentDir));
  actionFileExists(filePath);
}

export function assertActionMetadataIdentity(
  filePath: string,
  metadata: Pick<M7Metadata, 'id'>,
): void {
  const fileId = basename(filePath).replace(/\.ya?ml$/i, '');
  if (metadata.id !== fileId) {
    throw new Error(
      `Action metadata id ${metadata.id} does not match filename identity ${fileId}.`,
    );
  }
}
