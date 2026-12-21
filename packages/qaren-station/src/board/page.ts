// Runs in the browser. It only reads /board.json and draws it with text nodes, never as markup.
import type { Board, CliStage, Health, Lane, Row } from './view.ts';

// The page reads again this long after the last answer, and gives up on one after READ_TIMEOUT_MS.
// The station answers within about two seconds, so a step reaches the page within five.
const PAUSE_MS = 1000;
const READ_TIMEOUT_MS = 4000;

const LANES: [Lane, string][] = [
  ['waiting', 'Waiting'],
  ['planning', 'Planning'],
  ['running', 'Running'],
  ['reporting', 'Reporting'],
  ['finished', 'Finished today'],
];

const CLI_STAGE: Record<CliStage, string> = {
  preflight: 'checking the Mac',
  deps: 'installing',
  build_decision: 'building',
  host_wait: 'waiting for memory',
  build_lock_wait: 'waiting for a build slot',
  prebuild: 'building',
  native_build: 'building',
  install_launch_ready: 'launching the app',
  verify: 'checking the commit',
  attach: 'connecting',
  steps: 'walking the plan',
  recording: 'recording',
  cleanup: 'cleaning up',
};

const PAUSE: Record<string, string> = {
  preflight: 'the Mac did not pass its check',
  'cleanup-unproven': 'an earlier run is not proven cleaned up',
  'device-busy': 'the simulator is in use by something else',
  'process-still-running': 'an earlier run has not ended',
};

const SIMULATOR: Record<string, string> = {
  booted: 'booted',
  shutdown: 'shut down',
  missing: 'missing',
  unknown: 'unknown',
};

// The station's clock minus this browser's, so elapsed times agree with the station.
let skew = 0;
let board: Board | null = null;
let readAt = 0;
let failing = false;
let healthShown = '';

function element(tag: string, className = '', text = ''): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h} h ${m} min`;
  if (m > 0) return `${m} min ${String(s).padStart(2, '0')} s`;
  return `${s} s`;
}

const clock = (iso: string): string =>
  new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

const stationNow = (): number => Date.now() + skew;

function stageText(row: Row): string {
  if (row.stage === 'queued') return 'waiting for its turn';
  if (row.stage === 'planning') return 'preparing the plan';
  if (row.stage === 'running') {
    const cli = row.steps?.stage;
    return cli ? CLI_STAGE[cli] : 'running';
  }
  if (row.stage === 'reporting') return 'posting the report';
  // A job whose report or note is saved is noting only to take its label off.
  if (row.stage === 'noting') return row.posted ? 'removing the label' : 'posting a note';
  return row.endedAt ? `ended ${clock(row.endedAt)}` : '';
}

function outcomeBadge(row: Row): HTMLElement | null {
  switch (row.outcome) {
    case 'PASS':
      return element('span', 'badge pass', 'PASS');
    case 'FAIL':
      return element('span', 'badge fail', 'FAIL');
    case 'REFUSED':
      return element('span', 'badge noted', 'REFUSED');
    case 'reported':
      return element('span', 'badge idle', 'Reported');
    case 'noted':
      return element('span', 'badge noted', 'Note');
    case 'abandoned':
      // GitHub kept failing the station's note or its label removal, or the reads that would show
      // which, so only that is said; a saved report or note still shows as its link.
      return element('span', 'badge abandoned', 'GitHub failed');
    case 'withdrawn':
      return element('span', 'badge idle', 'Withdrawn');
    default:
      // The lane already says where a job that goes on is.
      return row.endedAt ? element('span', 'badge idle', 'Ended') : null;
  }
}

function jobCard(row: Row): HTMLElement {
  const card = element('li', 'job');
  card.dataset.pr = String(row.pr);
  const top = element('div', 'top');
  const title = element('span', 'who');
  title.append(element('span', 'pr', `#${row.pr}`));
  if (row.author) title.append(` @${row.author}`);
  const badge = outcomeBadge(row);
  top.append(title);
  if (badge) top.append(badge);
  card.append(top);

  const facts = element('div', 'facts');
  facts.append(element('span', '', stageText(row)));
  const end = row.endedAt ? Date.parse(row.endedAt) : stationNow();
  const time = duration(end - Date.parse(row.since));
  const elapsed = element('span', 'time', row.endedAt ? `took ${time}` : time);
  elapsed.dataset.since = row.since;
  if (!row.endedAt) elapsed.dataset.live = '';
  facts.append(elapsed);
  if (row.steps) {
    const { total, passed, failed } = row.steps;
    if (total > 0) {
      const steps = `${total} step${total === 1 ? '' : 's'}: ${passed} passed${failed ? `, ${failed} failed` : ''}`;
      facts.append(element('span', '', steps));
    }
  }
  if (row.refusalCode) facts.append(element('span', 'mono', row.refusalCode));
  if (row.attempt > 1) facts.append(element('span', '', `attempt ${row.attempt}`));
  if (row.planSource) {
    facts.append(
      element('span', '', row.planSource === 'staged' ? 'prepared plan' : 'default plan'),
    );
  }
  if (row.link) {
    const link = element('a', '', row.reported ? 'Report' : 'Note');
    link.setAttribute('href', row.link);
    link.setAttribute('rel', 'noreferrer noopener');
    link.setAttribute('target', '_blank');
    facts.append(link);
  }
  card.append(facts);
  return card;
}

function drawHealth(health: Health): void {
  const parts: HTMLElement[] = [];
  if (health.pause) {
    const cause = PAUSE[health.pause.cause] ?? health.pause.cause;
    parts.push(element('span', 'paused', `Paused since ${clock(health.pause.since)}: ${cause}`));
  }
  parts.push(
    element(
      'span',
      '',
      health.lastPollAt
        ? `Last successful look at GitHub ${clock(health.lastPollAt)}`
        : 'No successful look at GitHub yet',
    ),
  );
  if (health.lastPollFailed) parts.push(element('span', 'bad', 'The latest look failed'));
  const simulator = SIMULATOR[health.simulator] ?? health.simulator;
  parts.push(
    element('span', health.simulator === 'missing' ? 'bad' : '', `Simulator ${simulator}`),
  );
  const version = element('span', '', 'QaReN ');
  version.append(element('span', 'mono', health.qaren ?? 'unknown'));
  parts.push(version);
  // The line is read aloud when it changes, so it is replaced only then.
  const shown = parts.map((part) => `${part.className}:${part.textContent}`).join('\n');
  if (shown === healthShown) return;
  healthShown = shown;
  document.getElementById('health')!.replaceChildren(...parts);
}

// The link that had focus, found again by its address after the lanes are drawn anew. A pull
// request labelled twice has a report for each, so its number alone is not enough.
function focusedLink(): string | null {
  const active = document.activeElement;
  return active instanceof HTMLAnchorElement ? active.getAttribute('href') : null;
}

function draw(): void {
  if (!board) return;
  drawHealth(board.health);
  const focused = focusedLink();
  const lanes = document.getElementById('lanes')!;
  lanes.replaceChildren(
    ...LANES.map(([lane, name]) => {
      const rows = board!.lanes[lane];
      const section = element(
        'section',
        `lane${rows.length > 0 && lane !== 'finished' && lane !== 'waiting' ? ' current' : ''}`,
      );
      section.setAttribute('aria-label', name);
      const heading = element('h2');
      heading.append(element('span', '', name), element('span', 'mono', String(rows.length)));
      section.append(heading);
      if (rows.length === 0) section.append(element('p', 'empty', 'None'));
      else {
        const list = element('ol');
        list.append(...rows.map(jobCard));
        section.append(list);
      }
      return section;
    }),
  );
  lanes.removeAttribute('aria-busy');
  if (focused) {
    const again = [...lanes.querySelectorAll('a')].find((a) => a.getAttribute('href') === focused);
    again?.focus({ preventScroll: true });
  }
}

function tick(): void {
  for (const node of document.querySelectorAll<HTMLElement>('[data-live]')) {
    node.textContent = duration(stationNow() - Date.parse(node.dataset.since!));
  }
  const updated = document.getElementById('updated')!;
  if (readAt === 0) {
    if (failing) {
      updated.className = 'stale';
      updated.textContent = 'The station is not answering yet. The page keeps trying.';
    }
    return;
  }
  updated.className = failing ? 'stale' : '';
  updated.textContent = failing
    ? `The station is not answering. Last read ${new Date(readAt).toLocaleTimeString()}`
    : `Updated ${new Date(readAt).toLocaleTimeString()}`;
}

// One read at a time: the next starts only after this one answered or gave up, so an older
// answer never draws over a newer one.
async function read(): Promise<void> {
  try {
    const response = await fetch('/board.json', {
      cache: 'no-store',
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(String(response.status));
    board = (await response.json()) as Board;
    readAt = Date.now();
    skew = Date.parse(board.now) - readAt;
    failing = false;
    draw();
  } catch {
    failing = true;
  }
  tick();
  setTimeout(() => void read(), PAUSE_MS);
}

void read();
setInterval(tick, 1000);
