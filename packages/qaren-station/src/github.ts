import { writeFileSync } from 'node:fs';
import { LABEL, type Request } from './domain.ts';
import { run, type Result } from './processes.ts';

// How the station is known to GitHub. Every `gh` and `qaren` child gets this environment at the
// moment it starts, so a sign-in that renews itself can hand out a fresh value each time.
export interface SignIn {
  environment(): Promise<NodeJS.ProcessEnv>;
  // Why the sign-in cannot be used now, or null.
  problem(env: NodeJS.ProcessEnv): Promise<string | null>;
}

// The account `gh auth login` stored for this macOS user.
export const ghAccount: SignIn = {
  environment: async () => ({}),
  problem: async (env) => {
    // The same question the CLI asks before it answers GITHUB_AUTH_UNAVAILABLE. With another one,
    // a run could be refused and repeated for ever while this check passes.
    const status = await run('gh', ['auth', 'status'], { env });
    if (status.code === null) return 'gh did not run; is it on the PATH the station started with?';
    return status.code === 0 ? null : 'gh auth status reports an account that is not signed in';
  },
};

export interface Comment {
  url: string;
  body: string;
}

export interface PullRequest {
  open: boolean;
  head: string;
  branch: string;
  // The label event that stands now, or null when the label is off.
  eventId: string | null;
  ownComments: Comment[];
}

const LABELED = `labels(first: 100) { nodes { name } }
  timelineItems(last: 100, itemTypes: [LABELED_EVENT]) {
    nodes { ... on LabeledEvent { id createdAt label { name } } }
  }`;

const POLL = `query($owner: String!, $name: String!, $label: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, labels: [$label], first: 50, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { number headRefOid isCrossRepository author { login } ${LABELED} }
    }
  }
}`;

const READ = `query($owner: String!, $name: String!, $pr: Int!, $before: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      state headRefOid headRefName ${LABELED}
      comments(last: 100, before: $before) {
        pageInfo { hasPreviousPage startCursor }
        nodes { viewerDidAuthor url body }
      }
    }
  }
}`;

interface LabelState {
  labels: { nodes: { name: string }[] };
  timelineItems: { nodes: { id: string; createdAt: string; label: { name: string } }[] };
}

function labelEvent(node: LabelState): { id: string; createdAt: string } | null {
  if (!node.labels.nodes.some((label) => label.name === LABEL)) return null;
  const event = node.timelineItems.nodes.filter((item) => item.label.name === LABEL).at(-1);
  // Over a hundred later label events hide the one that added this label.
  return event ?? { id: 'unknown', createdAt: new Date(0).toISOString() };
}

export class GitHubError extends Error {}

export class GitHub {
  readonly repository: string;
  readonly environment: () => Promise<NodeJS.ProcessEnv>;

  constructor(repository: string, environment: () => Promise<NodeJS.ProcessEnv>) {
    this.repository = repository;
    this.environment = environment;
  }

  async labelled(): Promise<Request[]> {
    const requests: Request[] = [];
    let after: string | null = null;
    do {
      const data: {
        pullRequests: {
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
          nodes: (LabelState & {
            number: number;
            headRefOid: string;
            isCrossRepository: boolean;
            author: { login: string } | null;
          })[];
        };
      } = await this.#query(POLL, { label: LABEL, after });
      for (const node of data.pullRequests.nodes) {
        const event = labelEvent(node);
        if (!event) continue;
        requests.push({
          pr: node.number,
          head: node.headRefOid,
          // Anything but a clear no counts as a fork.
          fork: node.isCrossRepository !== false,
          author: node.author?.login ?? null,
          eventId: event.id,
          labeledAt: event.createdAt,
        });
      }
      const page = data.pullRequests.pageInfo;
      after = page.hasNextPage ? page.endCursor : null;
    } while (after);
    return requests;
  }

  async read(pr: number): Promise<PullRequest> {
    const ownComments: Comment[] = [];
    let before: string | null = null;
    for (;;) {
      const data: {
        pullRequest: LabelState & {
          state: string;
          headRefOid: string;
          headRefName: string;
          comments: {
            pageInfo: { hasPreviousPage: boolean; startCursor: string | null };
            nodes: { viewerDidAuthor: boolean; url: string; body: string }[];
          };
        };
      } = await this.#query(READ, { pr, before });
      const found = data.pullRequest;
      for (const comment of found.comments.nodes) {
        if (comment.viewerDidAuthor) ownComments.push({ url: comment.url, body: comment.body });
      }
      const page = found.comments.pageInfo;
      if (page.hasPreviousPage && page.startCursor) {
        before = page.startCursor;
        continue;
      }
      return {
        open: found.state === 'OPEN',
        head: found.headRefOid,
        branch: found.headRefName,
        eventId: labelEvent(found)?.id ?? null,
        ownComments,
      };
    }
  }

  // Whether `head` is still the branch's newest commit and got there before the label. A commit's own
  // dates come from whoever made it, so only GitHub's record of pushes counts.
  async stoodAt(pr: number, head: string, labeledAt: string): Promise<boolean> {
    const found = await this.read(pr);
    if (found.head !== head) return false;
    const answer = await this.#gh([
      'api',
      '--method',
      'GET',
      `repos/${this.repository}/activity`,
      '-f',
      `ref=refs/heads/${found.branch}`,
      '-F',
      'per_page=1',
    ]);
    if (answer.code !== 0) throw new GitHubError(`gh api activity failed: ${firstLine(answer)}`);
    const [newest] = JSON.parse(answer.stdout) as { after: string; timestamp: string }[];
    // Both times are whole seconds, so the same second does not say which came first.
    return newest?.after === head && Date.parse(newest.timestamp) < Date.parse(labeledAt);
  }

  // The file is kept beside the job, so what was posted can be read later.
  async comment(pr: number, file: string, body: string): Promise<string> {
    writeFileSync(file, body, { mode: 0o600 });
    const posted = await this.#gh([
      'pr',
      'comment',
      String(pr),
      '-R',
      this.repository,
      '--body-file',
      file,
    ]);
    if (posted.code !== 0) throw new GitHubError(`gh pr comment failed: ${firstLine(posted)}`);
    return posted.stdout.trim().split('\n').at(-1) ?? '';
  }

  async removeLabel(pr: number): Promise<void> {
    const removed = await this.#gh([
      'pr',
      'edit',
      String(pr),
      '-R',
      this.repository,
      '--remove-label',
      LABEL,
    ]);
    if (removed.code !== 0) throw new GitHubError(`gh pr edit failed: ${firstLine(removed)}`);
  }

  async #gh(args: string[]): Promise<Result> {
    return run('gh', args, { env: await this.environment() });
  }

  async #query<T>(query: string, variables: Record<string, string | number | null>): Promise<T> {
    const [owner, name] = this.repository.split('/');
    const fields = Object.entries({ owner, name, ...variables }).flatMap(([key, value]) =>
      value === null ? [] : [typeof value === 'number' ? '-F' : '-f', `${key}=${value}`],
    );
    const answer = await this.#gh(['api', 'graphql', '-f', `query=${query}`, ...fields]);
    if (answer.code !== 0) throw new GitHubError(`gh api graphql failed: ${firstLine(answer)}`);
    const data = (JSON.parse(answer.stdout) as { data: { repository: T } }).data.repository;
    if (!data) throw new GitHubError(`cannot read ${this.repository}`);
    return data;
  }
}

const firstLine = (result: Result): string =>
  result.stderr.trim().split('\n')[0]?.slice(0, 200) || `exit ${result.code}`;
