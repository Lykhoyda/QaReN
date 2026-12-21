// SQLite mirror of the action store. The JSON sidecar stays authoritative: a
// mirror failure is logged and swallowed, never thrown.
//
// One DB handle is opened per `projectRoot` and cached. It is opened lazily, and
// `migrateSidecars()` runs exactly once, on first write.

import { basename, dirname, sep } from 'node:path';
import { logger } from '../logger.js';
import type { ActionRuntimeState, RunRecord, RepairRecord } from './reusable-action.js';
import { openActionDb, type ActionDb } from './action-db.js';

const TAG = 'action-state-store';

// ─── Test seam ──────────────────────────────────────────────────────────────
// `undefined` ⇒ use the real `loadSqlite()`; `null` ⇒ force degradation;
// any value ⇒ pass through to openActionDb as the DatabaseSync ctor override.
let sqliteCtorOverride: unknown | undefined;

/**
 * Test seam. Sets the override passed through to `openActionDb`, and clears
 * the per-root handle cache so the next call re-resolves against the override.
 */
export function __setSqliteCtorForTest(ctor: unknown | null): void {
  // `null` is a meaningful override (force degraded); only `undefined` means
  // "no override" (fall through to the real loadSqlite()).
  sqliteCtorOverride = ctor;
  closeActionStoresForTest();
}

// ─── Per-root handle cache ────────────────────────────────────────────────────
// A present entry of `null` means "we attempted to open and it failed" (a
// failed-open marker), distinct from "never attempted" (no entry).
const dbCache = new Map<string, ActionDb | null>();

/**
 * Lazily open (and migrate sidecars exactly once on) the DB for `projectRoot`,
 * caching the handle. Caches `null` on open failure (a failed-open marker) so
 * we don't retry the open on every call.
 *
 * Returns `null` when sqlite is unavailable or the open failed.
 */
function dbFor(projectRoot: string): ActionDb | null {
  if (dbCache.has(projectRoot)) return dbCache.get(projectRoot) ?? null;

  const handle =
    sqliteCtorOverride === undefined
      ? openActionDb(projectRoot)
      : openActionDb(projectRoot, { sqliteCtor: sqliteCtorOverride as never });

  if (handle) {
    try {
      handle.migrateSidecars();
    } catch (err) {
      // A migration failure must not wedge the mirror — log + carry on with
      // the open handle (sidecars remain authoritative regardless).
      logger.debug(TAG, `migrateSidecars failed for ${projectRoot}: ${String(err)}`);
    }
  }
  dbCache.set(projectRoot, handle);
  return handle;
}

const idOf = (yamlFilePath: string): string => basename(yamlFilePath).replace(/\.ya?ml$/i, '');

/**
 * Writes ONLY to the DB and NEVER throws. The caller has already written the
 * sidecar in its own atomic pair-write, so writing it here would break that
 * atomicity.
 *
 * `projectRoot` is derived from `yamlFilePath` when not supplied: the
 * `.qaren/actions/<id>.yaml` convention means the project root is the
 * `.qaren` directory's parent.
 *
 * The index row is upserted (COALESCE semantics — omitted meta preserves
 * priors); a supplied run/repair record is APPENDED idempotently. The append
 * is a no-op when a row for `(action_id, ts)` already exists — this absorbs the
 * migration-boundary overlap: `dbFor()` lazily runs `migrateSidecars()` on the
 * first open, importing the authoritative sidecar history (which already
 * contains the record this mirror is about
 * to append), so a naive append would double-count the newest record.
 */
export function mirrorToDb(opts: {
  yamlFilePath: string;
  state: ActionRuntimeState;
  newRunRecord?: RunRecord;
  newRepairRecord?: RepairRecord;
  meta?: { appId?: string; path?: string; contentHash?: string; status?: string };
  /** Optional pre-resolved root; derived from `yamlFilePath` when absent. */
  projectRoot?: string;
}): void {
  const { yamlFilePath, state, newRunRecord, newRepairRecord, meta } = opts;
  try {
    const projectRoot = opts.projectRoot ?? projectRootFromYaml(yamlFilePath);
    if (!projectRoot) return;

    const handle = dbFor(projectRoot);
    if (!handle) return;

    const actionId = idOf(yamlFilePath);
    handle.upsertIndex(actionId, {
      appId: meta?.appId,
      path: meta?.path,
      contentHash: meta?.contentHash,
      status: meta?.status,
      revision: state.revision,
      statsJson: JSON.stringify(state.stats),
      mtimeBaseline: state.lastSeenMtimeMs,
      updatedAt: state.updatedAt,
    });

    if (newRunRecord) handle.insertRunRecord(actionId, newRunRecord);
    if (newRepairRecord) handle.insertRepairRecord(actionId, newRepairRecord);
  } catch (err) {
    logger.debug(
      TAG,
      `DB mirror failed for ${idOf(yamlFilePath)} (authoritative write succeeded): ${String(err)}`,
    );
  }
}

/**
 * Derive the project root from a `.qaren/actions/<id>.yaml` path: walk up
 * to the `.qaren` directory's parent. Returns null when the path doesn't
 * sit under an `.qaren/actions/` segment (synthetic/inline-yaml paths), so
 * the mirror is skipped rather than writing to a wrong root.
 */
function projectRootFromYaml(yamlFilePath: string): string | null {
  const actionsDir = dirname(yamlFilePath); // .../.qaren/actions
  const rnAgentDir = dirname(actionsDir); // .../.qaren
  const root = dirname(rnAgentDir); // project root
  if (basename(actionsDir) !== 'actions' || basename(rnAgentDir) !== '.qaren') {
    return null;
  }
  // Guard against a degenerate path (e.g. `actions.yaml` at fs root) yielding
  // an empty / separator-only root.
  if (!root || root === sep) return null;
  return root;
}

/** Close ALL cached handles and clear the cache. Test-only convenience. */
export function closeActionStoresForTest(): void {
  for (const handle of dbCache.values()) {
    if (!handle) continue;
    try {
      handle.close();
    } catch {
      /* best-effort */
    }
  }
  dbCache.clear();
}
