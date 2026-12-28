// Holds real macOS processes between the start of their exit and the zombie state.
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

// While the kernel closes an ending process's files, it waits 0.6 s for each terminal whose output
// nobody has read. Ten hold a process for up to 6 s; ending the program that owns them frees it.
const UNREAD_TERMINALS = `
log_user 0
for {set i 0} {$i < 10} {incr i} {
  spawn -noecho -pty
  close -slave
  send_user "$spawn_out(slave,name)\\n"
}
gets stdin
`;

/** `fill` is a bash prefix: the shell that runs it, and what it then execs, is held when it ends. */
export async function unreadTerminals(): Promise<{ fill: string; free: () => void }> {
  const owner = spawn('/usr/bin/expect', ['-c', UNREAD_TERMINALS], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let names = '';
  for await (const chunk of owner.stdout) {
    names += String(chunk);
    if (names.split('\n').length > 10) break;
  }
  const opened = names.trim().split(/\s+/);
  if (opened.length !== 10) throw new Error(`expect opened ${opened.length} of 10 terminals`);
  return {
    fill: opened
      .map((name, index) => `exec ${index + 10}<>${name}; printf unread >&${index + 10};`)
      .join(' '),
    free: () => owner.kill('SIGKILL'),
  };
}

export function psState(pid: number): string {
  return execFileSync('/bin/ps', ['-p', String(pid), '-o', 'state='], { encoding: 'utf8' }).trim();
}

// `?` for the run state: the kernel no longer gives the process's identity.
export const ENDING = /^\?\S*E/;

/** Returns once the process is ending, or already a zombie, so a missed hold cannot hang a test. */
export async function untilEnding(pid: number): Promise<void> {
  for (let state = psState(pid); !ENDING.test(state) && !state.startsWith('Z'); ) {
    await delay(2);
    state = psState(pid);
  }
}
