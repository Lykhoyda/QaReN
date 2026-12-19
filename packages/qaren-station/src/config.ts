import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export interface Config {
  repository: string;
  app: string;
  qarenConfig: string;
  qaren: string;
  qarenHome: string;
  device: string;
  state: string;
  defaultPlan: string;
  signIn: { kind: 'gh' };
  pollSeconds: number;
  minimumFreeGiB: number;
  lastResortSeconds: number;
  stopGraceSeconds: number;
  publishRetrySeconds: number[];
  passEnvironment: string[];
}

export class ConfigError extends Error {}

const PATHS = ['app', 'qarenConfig', 'qaren', 'qarenHome', 'state', 'defaultPlan'] as const;
const DEFAULTS = {
  signIn: { kind: 'gh' },
  pollSeconds: 30,
  minimumFreeGiB: 20,
  // Above the sum of the CLI's own default deadlines (about 1 h 35 min) with room for a build queue.
  lastResortSeconds: 14_400,
  // How long a run may take to tear itself down. Above the ten minutes the CLI gives an upload.
  stopGraceSeconds: 900,
  publishRetrySeconds: [30, 120, 300],
  passEnvironment: [],
};
const REQUIRED = ['repository', 'device', ...PATHS];

const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

export function loadConfig(path: string): Config {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new ConfigError(`cannot read the station config: ${(error as Error).message}`);
  }
  return parseConfig(parsed);
}

export function parseConfig(input: unknown): Config {
  const fail = (message: string): never => {
    throw new ConfigError(message);
  };
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return fail('the station config must be one JSON object');
  }
  const raw = { ...DEFAULTS, ...(input as Record<string, unknown>) } as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!REQUIRED.includes(key) && !(key in DEFAULTS)) fail(`unknown key ${key}`);
  }
  for (const key of REQUIRED) {
    if (typeof raw[key] !== 'string' || raw[key] === '') fail(`${key} is required`);
  }
  for (const key of PATHS) {
    if (!isAbsolute(raw[key] as string)) fail(`${key} must be an absolute path`);
  }
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(raw.repository as string)) {
    fail('repository must be owner/name on github.com');
  }
  if (!/^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/i.test(raw.device as string)) {
    fail('device must be the UUID of a simulator that only this station uses');
  }
  for (const key of ['pollSeconds', 'lastResortSeconds', 'stopGraceSeconds']) {
    if (!positive(raw[key])) fail(`${key} must be a positive number`);
  }
  if (typeof raw.minimumFreeGiB !== 'number' || !(raw.minimumFreeGiB >= 0)) {
    fail('minimumFreeGiB must be zero or more');
  }
  if (!Array.isArray(raw.publishRetrySeconds) || !raw.publishRetrySeconds.every(positive)) {
    fail('publishRetrySeconds must be a list of positive numbers');
  }
  if (
    !Array.isArray(raw.passEnvironment) ||
    !raw.passEnvironment.every((n) => typeof n === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(n))
  ) {
    fail('passEnvironment must be a list of environment variable names');
  }
  const signIn = raw.signIn as { kind?: unknown } | null;
  if (signIn?.kind !== 'gh') fail('signIn.kind must be gh');
  return raw as unknown as Config;
}
