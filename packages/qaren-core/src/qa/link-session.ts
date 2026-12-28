import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { execFile as execFileCb, isAbort, withDeadline } from '../domain/cancellation.js';
import { QaDispatchContext } from '../domain/qa-dispatch.js';
import {
  buildAndroidResolveLinkArgv,
  resolveIosLifecycleTarget,
  sendLink,
  type LinkCommand,
} from '../handlers/app-lifecycle.js';
import { tapSystemAlertOnce, type SystemAlertAnswer } from '../handlers/device-system-dialog.js';
import { linkQuestion, linkScheme } from './open-link.js';
import type { Block, Item } from './plan.js';

/**
 * The Open link line's reach outside the walk: what the installed app and its launcher take, the one send, and
 * the iOS question that can follow it. The walker decides when to send and what a read after it means.
 */

const command = promisify(execFileCb) as LinkCommand;

const PROMPT_POLL_MS = 500;
// The prompt came 0.8 s after the command on a loaded computer, and iOS asks once per app and simulator.
const PROMPT_WATCH_MS = 5_000;
// A prompt that was seen gets longer: one tap on it takes the runner up to 2.5 s.
const PROMPT_ANSWER_MS = 10_000;
const TAP_LIMIT_MS = 5_000;
const OLDEST_LAUNCHER = 56;

type LinkItem = Item & { kind: 'link' };
const linkItems = (blocks: readonly Block[]): LinkItem[] =>
  blocks.flatMap((block) => block.items.filter((item): item is LinkItem => item.kind === 'link'));

export const planHasLinkStep = (blocks: readonly Block[]): boolean => linkItems(blocks).length > 0;

export type LinkRefusalCode =
  | 'LINK_SCHEME_NOT_REGISTERED'
  | 'LINK_SCHEME_UNREADABLE'
  | 'LINK_WARM_UNSUPPORTED';

export interface LinkApp {
  platform: 'ios' | 'android';
  appId: string;
  deviceId: string;
}

const UNREADABLE = {
  code: 'LINK_SCHEME_UNREADABLE' as const,
  message:
    'QaReN could not read which links the installed app takes, so it did not start the plan; nothing was sent',
};

// Resolved as Node does from the app, so a hoisted or linked package is found where the app finds it.
function launcherMajor(appRoot: string): number | undefined {
  try {
    const client = createRequire(join(appRoot, 'package.json')).resolve(
      'expo-dev-client/package.json',
    );
    const launcher = createRequire(client).resolve('expo-dev-launcher/package.json');
    const { version } = JSON.parse(readFileSync(launcher, 'utf8')) as {
      version?: unknown;
    };
    const major = typeof version === 'string' ? Number.parseInt(version, 10) : Number.NaN;
    return Number.isNaN(major) ? undefined : major;
  } catch {
    return undefined;
  }
}

// simctl prints an app's entries in the old property list format: a value with other than plain characters is in
// quotes, where a character outside ASCII is written as its UTF-16 units.
function simctlEntry(printed: string, key: string): string {
  const value = new RegExp(`^\\s*${key} = (.*);$`, 'm').exec(printed)?.[1];
  if (!value) throw new Error(`simctl named no ${key}`);
  if (!value.startsWith('"')) return value;
  return value
    .slice(1, -1)
    .replace(/\\(?:U([0-9a-f]{4})|(.))/g, (_, unit: string | undefined, char: string) =>
      unit ? String.fromCharCode(Number.parseInt(unit, 16)) : char,
    );
}

async function iosLinkFacts(
  app: LinkApp,
  run: LinkCommand,
): Promise<{ schemes: ReadonlySet<string>; question: string }> {
  const options = { timeout: 5_000, encoding: 'utf8' as const };
  const device = resolveIosLifecycleTarget(app.deviceId);
  const { stdout: installed } = await run(
    'xcrun',
    ['simctl', 'appinfo', device, app.appId],
    options,
  );
  const info = join(simctlEntry(installed, 'Path'), 'Info.plist');
  let types: unknown;
  try {
    const { stdout } = await run(
      'plutil',
      ['-extract', 'CFBundleURLTypes', 'json', '-o', '-', info],
      options,
    );
    types = JSON.parse(stdout);
  } catch (error) {
    // plutil ends with an error for an app that registers no scheme at all.
    const { stdout, stderr } = error as { stdout?: unknown; stderr?: unknown };
    if (isAbort(error) || !/No value at that key path/.test(`${stdout}${stderr}`)) throw error;
    types = [];
  }
  const schemes = (Array.isArray(types) ? types : []).flatMap((type: unknown) => {
    const listed = (type as { CFBundleURLSchemes?: unknown } | null)?.CFBundleURLSchemes;
    return Array.isArray(listed) ? listed : [];
  });
  return {
    schemes: new Set(schemes.map((scheme) => String(scheme).toLowerCase())),
    // Not the app's own Info.plist: this is the name iOS shows, which can be localized, or the bundle's file name.
    question: linkQuestion(simctlEntry(installed, 'CFBundleDisplayName')),
  };
}

async function androidTakes(app: LinkApp, url: string, run: LinkCommand): Promise<boolean> {
  const { stdout } = await run(
    'adb',
    buildAndroidResolveLinkArgv(app.appId, app.deviceId, url.replace(/[?#].*$/s, '')),
    { timeout: 5_000, encoding: 'utf8' },
  );
  if (/^\s*packageName=/m.test(stdout)) return true;
  if (/No activity found/.test(stdout)) return false;
  throw new Error('the resolver gave no answer QaReN knows');
}

// The plan's link lines against the installed app, once the session is open and before the first line. An iOS app
// that takes them all gives the title of the question iOS asks before it opens a link in it.
export async function admitPlannedLinks(
  app: LinkApp & { appRoot: string; installed: boolean },
  blocks: readonly Block[],
  budgetMs: number,
  run: LinkCommand = command,
): Promise<{ code: LinkRefusalCode; message: string } | { question?: string }> {
  const items = linkItems(blocks);
  if (items.length === 0) return {};
  if (app.platform === 'ios' && !app.installed) {
    const major = launcherMajor(app.appRoot);
    if (major === undefined || major < OLDEST_LAUNCHER)
      return {
        code: 'LINK_WARM_UNSUPPORTED',
        message: `${
          major === undefined
            ? "QaReN did not find the app's expo-dev-launcher package"
            : `the app uses expo-dev-launcher ${major}`
        }; on Expo SDK 55 and older the link may not reach the app; nothing was sent`,
      };
  }
  try {
    return await withDeadline(
      performance.now() + Math.max(1, budgetMs),
      new Error('the link admission deadline passed'),
      async () => {
        const ios = app.platform === 'ios' ? await iosLinkFacts(app, run) : undefined;
        for (const { line, url } of items) {
          const taken = ios
            ? ios.schemes.has(linkScheme(url).toLowerCase())
            : await androidTakes(app, url, run);
          if (!taken)
            return {
              code: 'LINK_SCHEME_NOT_REGISTERED' as const,
              message: `line ${line}: the installed app does not take this ${linkScheme(
                url,
              )}:// link from outside; nothing was sent`,
            };
        }
        return ios ? { question: ios.question } : {};
      },
    );
  } catch (error) {
    if (isAbort(error)) throw error;
    return UNREADABLE;
  }
}

// other: an alert that is not the link's own was in front, so nothing on it was tapped.
export type LinkPrompt = 'answered' | 'none' | 'other';
export type LinkSend = 'failed' | 'prompt-open' | LinkPrompt;

export interface LinkContext {
  line: number;
  now(): number;
  sleep(ms: number): Promise<void>;
  cancelled?(): boolean;
}

export interface LinkSession {
  // iOS only: the title of the one question QaReN answers for the link.
  question?: string;
  // Android only: its captures carry no process id.
  appProcess?(): Promise<number | undefined>;
  // A named mock run only: rejects when the app is no longer the one that confirmed the scenario. The caller
  // asks before it counts the send, because a link starts an app that has ended, and starts it without its mocks.
  prove?(): Promise<unknown>;
  // Sends once, in the caller's authorized dispatch, and answers iOS's own question about the link.
  open(url: string, context: LinkContext): Promise<LinkSend>;
  // One Cancel on the link's own prompt that is still open.
  cancelPrompt(context: LinkContext): Promise<void>;
}

export function createLinkSession(
  // question: iOS only, from admitPlannedLinks.
  app: LinkApp & { question?: string },
  deps: {
    appProcess?(): Promise<number | undefined>;
    prove?(): Promise<unknown>;
    track<T>(operation: () => Promise<T>): Promise<T>;
    openLink?: (url: string) => Promise<'sent' | 'failed'>;
    tap?: (
      button: { title: string; label: string },
      context: QaDispatchContext,
    ) => Promise<SystemAlertAnswer>;
  },
): LinkSession {
  const { track, prove, openLink = (url: string) => sendLink(app, url) } = deps;
  const { tap = tapSystemAlertOnce } = deps;
  const { question } = app;
  // The send's own context ends with the read it was decided on, so every tap gets one of its own.
  const answer = (title: string, label: string, { line, now, cancelled }: LinkContext) => {
    const send = () =>
      track(() =>
        tap({ title, label }, new QaDispatchContext(now() + TAP_LIMIT_MS, now, cancelled, line)),
      );
    return prove ? prove().then(send) : send();
  };

  return {
    ...(deps.appProcess ? { appProcess: deps.appProcess } : {}),
    ...(prove ? { prove } : {}),
    ...(question === undefined ? {} : { question }),
    async open(url, context) {
      if ((await track(() => openLink(url))) === 'failed') return 'failed';
      if (question === undefined) return 'none';
      const startedAt = context.now();
      let asked = false;
      for (;;) {
        const alert = await answer(question, 'Open', context);
        if (alert === 'closed') return 'answered';
        if (alert === 'other') return asked ? 'answered' : 'other';
        // A tap whose effect was not seen had closed the prompt after all.
        if (alert === 'no-alert' && asked) return 'answered';
        if (alert === 'open') asked = true;
        const limit = asked ? PROMPT_ANSWER_MS : PROMPT_WATCH_MS;
        if (context.now() - startedAt + PROMPT_POLL_MS > limit) break;
        await context.sleep(PROMPT_POLL_MS);
      }
      if (!asked) return 'none';
      return (await answer(question, 'Cancel', context)) === 'no-alert'
        ? 'answered'
        : 'prompt-open';
    },
    async cancelPrompt(context) {
      if (question !== undefined) await answer(question, 'Cancel', context);
    },
  };
}
