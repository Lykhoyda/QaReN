import { execFileSync, spawnSync } from '../device-exec.js';
import { readdirSync, readFileSync } from 'node:fs';
import { probeProcessBirth } from '../lifecycle/process-birth.js';
import type { ProcessBirth } from '../lifecycle/process-birth.js';

export interface AndroidProvisioningProcess {
  pid: number;
  pgid: number;
  state: string;
}

// The CLI gives its core a dedicated process group. Gradle and adb inherit it;
// provisioning disables persistent build daemons so writers cannot outlive it.
export function readAndroidProvisioningProcesses(): AndroidProvisioningProcess[] | undefined {
  try {
    if (process.platform === 'linux') {
      const processes: AndroidProvisioningProcess[] = [];
      for (const name of readdirSync('/proc')) {
        if (!/^\d+$/.test(name)) continue;
        let stat: string;
        try {
          stat = readFileSync(`/proc/${name}/stat`, 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          return undefined;
        }
        const end = stat.lastIndexOf(')');
        if (end < 0) return undefined;
        const fields = stat
          .slice(end + 1)
          .trim()
          .split(/\s+/);
        const pgid = Number(fields[2]);
        if (!Number.isSafeInteger(pgid) || pgid < 0 || !fields[0]) return undefined;
        processes.push({ pid: Number(name), pgid, state: fields[0] });
      }
      return processes;
    }
    if (process.platform === 'darwin') {
      const ps = spawnSync('/bin/ps', ['-axo', 'pid=,pgid=,state='], {
        encoding: 'utf8',
        timeout: 2_000,
        maxBuffer: 10 * 1024 * 1024,
      });
      if (ps.error || ps.status !== 0) return undefined;
      return (
        ps.stdout
          .trim()
          .split('\n')
          .map((line) => {
            const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
            if (!match) throw new Error('unreadable process group');
            return { pid: Number(match[1]), pgid: Number(match[2]), state: match[3] };
          })
          // This ps inherits the caller's group, so it lists itself there as a live member.
          .filter((entry) => entry.pid !== ps.pid)
      );
    }
  } catch {}
  return undefined;
}

export function androidProvisioningProcessGroup(pid: number): number | undefined {
  try {
    const raw =
      process.platform === 'linux'
        ? readFileSync(`/proc/${pid}/stat`, 'utf8')
        : execFileSync('/bin/ps', ['-p', String(pid), '-o', 'pgid='], {
            encoding: 'utf8',
            timeout: 2_000,
          });
    const value =
      process.platform === 'linux'
        ? raw
            .slice(raw.lastIndexOf(')') + 1)
            .trim()
            .split(/\s+/)[2]
        : raw.trim();
    const pgid = Number(value);
    return Number.isSafeInteger(pgid) && pgid > 0 ? pgid : undefined;
  } catch {
    return undefined;
  }
}

// True for a process that had ended when it was listed. macOS's ps marks an ending process with an E
// before it is a zombie, and the birth probe says when nothing of it can still write. A process
// listed without the mark may have started another one since, so its end takes a newer listing.
function hadEnded(entry: AndroidProvisioningProcess): boolean {
  if (entry.state.startsWith('Z')) return true;
  if (!entry.state.includes('E')) return false;
  const probe = probeProcessBirth(entry.pid);
  return probe.status === 'absent' && probe.reason !== 'foreign';
}

export function androidProvisioningGroupPresence(pgid: number): 'live' | 'absent' | 'unknown' {
  const processes = readAndroidProvisioningProcesses();
  if (!processes) return 'unknown';
  return processes.some((entry) => entry.pgid === pgid && !hadEnded(entry)) ? 'live' : 'absent';
}

// One pass: true once no child is left, false when a read disproves the ownership, and undefined
// while a child is still there or a read failed. Only a later pass can settle those.
function signalAndroidProvisioningChildren(
  owner: ProcessBirth,
  pgid: number,
  deadline: number,
): boolean | undefined {
  const self = probeProcessBirth(owner.pid);
  if (self.status === 'unknown') return undefined;
  if (self.status !== 'present' || self.birth.token !== owner.token) return false;
  const processes = readAndroidProvisioningProcesses();
  if (!processes) return undefined;
  if (!processes.some((entry) => entry.pid === owner.pid && entry.pgid === pgid)) return false;
  const children = processes.filter(
    (entry) => entry.pgid === pgid && entry.pid !== owner.pid && !hadEnded(entry),
  );
  if (!children.length) return true;
  for (const child of children) {
    if (performance.now() >= deadline) return false;
    // A pid can be reused between inventory and signaling. Bind both birth
    // and current group membership before stopping an owned writer.
    const before = probeProcessBirth(child.pid);
    if (before.status !== 'present') continue;
    const current = readAndroidProvisioningProcesses()?.find((entry) => entry.pid === child.pid);
    const after = probeProcessBirth(child.pid);
    if (!current || after.status !== 'present') continue;
    if (current.pgid !== pgid || after.birth.token !== before.birth.token) return false;
    try {
      process.kill(child.pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false;
    }
  }
  return undefined;
}

export async function stopAndroidProvisioningChildren(
  owner: ProcessBirth,
  pgid: number,
): Promise<boolean> {
  // Never signal peers in an inherited/shared group. The production core is
  // its group leader; an unscoped library caller must recover explicitly.
  if (owner.pid !== process.pid || pgid !== owner.pid) return false;
  const deadline = performance.now() + 30_000; // existing Android rebuild cleanup bound
  for (;;) {
    const stopped = signalAndroidProvisioningChildren(owner, pgid, deadline);
    if (stopped !== undefined) return stopped;
    if (performance.now() >= deadline) return false;
    // Cleanup must finish even after the caller's cancellation scope aborts.
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}
