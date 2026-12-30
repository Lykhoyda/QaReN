import { isAbsolute } from 'node:path';
import {
  literalCheck,
  loadBlock,
  loginStepsAllowed,
  readBlock,
  type StoredStep,
} from './blocks.js';
import type { CorpusScope } from '../domain/action-store.js';
import {
  collectInputInventory,
  planDiagnostics,
  planHash,
  planInstalledHideLines,
  planRestartLines,
  planRequiredApp,
  type RefusedLine,
} from './plan.js';
import { InputPrivacyRefusal, RunInputs, withInputs } from './inputs.js';
import { parsePrivateOnScreen } from './listed-private.js';
import { ObservedPrivacy } from './privacy.js';
import { isScreenContent } from './screen-content.js';
import { isRecord, type Judge } from './questions.js';
import { preflightPlan } from './preflight.js';
import { keyboardEnterRefusal, planHasKeyboardEnter } from './keyboard-enter.js';
import { requestFaultRefusal } from './request-faults.js';
import {
  MOCK_PROTOCOL_UNAVAILABLE,
  MOCK_PROTOCOL_VERSION,
  MOCK_REQUEST_FAULT_CONFLICT,
  MockRefused,
  validMockScenario,
} from './mock-scenario.js';
import { planHasKeyboardHide } from './keyboard-hide-session.js';
import { HIDE_MESSAGES, KEYBOARD_PLATFORM_UNSUPPORTED } from '../domain/keyboard-hide.js';
import { DOUBLE_TAP_ANDROID_REFUSAL, DOUBLE_TAP_UNSUPPORTED } from '../domain/double-tap.js';
import { physicalPlanRefusal } from './physical-read-only.js';
import { NAVIGATION_ONLY_ANDROID, navigationOnly } from './interaction-policy.js';

function navigationTargets(value: unknown, quotedOnly: boolean): string[] | 'invalid' | undefined {
  if (value === undefined) return undefined;
  if (
    !quotedOnly ||
    !isRecord(value) ||
    Object.keys(value).join(',') !== 'targets' ||
    !Array.isArray(value.targets) ||
    !value.targets.every((target) => typeof target === 'string' && target.trim() !== '')
  )
    return 'invalid';
  return value.targets;
}

export interface LoginSnapshot {
  slug: string;
  content: string | null;
}

class UnparseablePlan extends Error {
  constructor(readonly refused: RefusedLine[]) {
    super('the plan does not parse');
  }
}

export function eligibleLogin(
  slug: string,
  content: string | null,
  appId: string,
  platform: string,
): LoginSnapshot {
  if (content !== null) {
    const stored = readBlock(content);
    if (
      'invalid' in stored ||
      stored.header.appId !== appId ||
      stored.header.platform !== platform ||
      !loginStepsAllowed(stored.steps)
    )
      content = null;
  }
  return { slug, content };
}

export function ownedLogin(
  slug: string,
  appRoot: string,
  appId: string,
  platform: string,
  scope?: CorpusScope,
): LoginSnapshot {
  let content: string | null = null;
  try {
    content = loadBlock(appRoot, slug, scope);
  } catch {
    /* Unreadable blocks cannot replay. */
  }
  return eligibleLogin(slug, content, appId, platform);
}

type ScannedPlan = ReturnType<typeof collectInputInventory>;

// A mocked plan with a request fault or a restart line stops here, before any file, input or model is read.
function scanInputs(plan: string, mocked: boolean, platform?: 'ios' | 'android'): ScannedPlan {
  const scanned = collectInputInventory(plan);
  if (scanned.refused.length) throw new UnparseablePlan(scanned.refused);
  if (mocked && scanned.hasRequestFaults) throw new MockRefused(MOCK_REQUEST_FAULT_CONFLICT);
  const restarts = mocked ? planRestartLines(plan, platform === 'ios' ? 'ios' : 'mocked') : [];
  if (restarts.length) throw new UnparseablePlan(restarts);
  return scanned;
}

export function inputInventory(
  plan: string,
  login?: LoginSnapshot,
  scanned = scanInputs(plan, false),
): { requiredInputs: string[]; nonSecretInputs?: string[] } {
  const invalid = () => new Error('CORE_REFUSED: runtime input inventory refused');
  const declarations = new Map(
    scanned.names.map((name) => [name, scanned.nonSecretInputs.includes(name)]),
  );
  if (login?.content) {
    const stored = readBlock(login.content);
    if ('invalid' in stored) throw invalid();
    for (const step of stored.steps) {
      if (step.input === undefined || step.kind !== 'fill') continue;
      const nonSecret = step.sensitivity === 'non-secret';
      if (declarations.has(step.input) && declarations.get(step.input) !== nonSecret)
        throw invalid();
      declarations.set(step.input, nonSecret);
    }
  }
  const nonSecretInputs = [...declarations]
    .filter(([, nonSecret]) => nonSecret)
    .map(([name]) => name)
    .sort();
  return {
    requiredInputs: [...declarations.keys()].sort(),
    ...(nonSecretInputs.length ? { nonSecretInputs } : {}),
  };
}

export function requiredInputs(plan: string, login?: LoginSnapshot): string[] {
  return inputInventory(plan, login).requiredInputs;
}

export function assertLoginPolicy(login: LoginSnapshot | undefined, inputs: RunInputs): void {
  if (!login?.content) return;
  const stored = readBlock(login.content);
  if ('invalid' in stored) throw new Error('CORE_REFUSED: runtime input inventory refused');
  const hash = stored.header.planHash;
  if (inputs.nonSecretNames().length || hash.startsWith('ns')) {
    if (
      (hash.includes(':') && !/^ns1:[a-f0-9]{64}$/.test(hash)) ||
      hash !== planHash(stored.steps, inputs.nonSecretNames())
    )
      throw new Error('CORE_REFUSED: saved login input policy refused');
  }
}

export async function parseInputPreflight(value: unknown, judge: Judge): Promise<object> {
  try {
    return await inputPreflight(value, judge);
  } catch (error) {
    if (error instanceof UnparseablePlan)
      return { ok: false, code: 'PLAN_UNPARSEABLE', refused: planDiagnostics(error.refused) };
    if (error instanceof MockRefused)
      return { ok: false, code: error.code, message: error.message };
    if (!isRecord(value) || value.mockScenario === undefined) throw error;
    // The CLI picks its advice from this cause: a mocked run never reads the message.
    return {
      ok: false,
      code: 'CORE_REFUSED',
      message: 'runtime input preflight refused',
      cause: error instanceof InputPrivacyRefusal ? 'privacy' : 'input',
    };
  }
}

const MOCK_REQUEST_KEYS: Readonly<Record<string, readonly string[]>> = {
  'input-inventory': [
    'v',
    'phase',
    'plan',
    'platform',
    'appId',
    'login',
    'privateOnScreen',
    'mockScenario',
  ],
  'plan-preflight': [
    'v',
    'phase',
    'plan',
    'platform',
    'appId',
    'inputProtocol',
    'inputs',
    'loginSnapshot',
    'privateOnScreen',
    'mockScenario',
  ],
};

// A request this core only half understands is refused, never run as an ordinary check.
function mockRequested(value: Record<string, unknown>): boolean {
  if (value.mockScenario === undefined) return false;
  const known = MOCK_REQUEST_KEYS[String(value.phase)] ?? [];
  if (
    !validMockScenario(value.mockScenario, 'preflight') ||
    !Object.keys(value).every((key) => known.includes(key))
  )
    throw new MockRefused(MOCK_PROTOCOL_UNAVAILABLE);
  return true;
}

function loginStepKind(step: StoredStep): string {
  if (step.kind === 'check') return literalCheck(step) ? 'check-literal' : 'check-phrase';
  return step.kind === 'press' && step.double ? 'press-double' : step.kind;
}

// Kinds only: the CLI matches a replayed login step to its kind and never sees the step's words.
function loginStepKinds(content: string | null | undefined): { loginSteps?: string[] } {
  const stored = content ? readBlock(content) : undefined;
  return stored && !('invalid' in stored) ? { loginSteps: stored.steps.map(loginStepKind) } : {};
}

function requiredAppReply(plan: unknown): { requiredApp: object | null } {
  const { version, build } = planRequiredApp(plan as string) ?? {};
  return version === undefined && build === undefined
    ? { requiredApp: null }
    : { requiredApp: { version, build } };
}

async function inputPreflight(value: unknown, judge: Judge): Promise<object> {
  const invalid = () => new Error('CORE_REFUSED: runtime input preflight refused');
  if (
    !isRecord(value) ||
    value.v !== 1 ||
    typeof value.plan !== 'string' ||
    typeof value.appId !== 'string' ||
    (value.platform !== 'ios' && value.platform !== 'android')
  )
    throw invalid();
  const platform = value.platform;
  const mocked = mockRequested(value);
  const mockProtocol = mocked ? { mockProtocol: MOCK_PROTOCOL_VERSION } : {};
  if (value.phase === 'input-inventory') {
    const scanned = scanInputs(value.plan, mocked, platform);
    let loginSnapshot: LoginSnapshot | undefined;
    if (value.login !== undefined) {
      if (
        !isRecord(value.login) ||
        typeof value.login.slug !== 'string' ||
        !isRecord(value.login.source)
      )
        throw invalid();
      const source = value.login.source;
      if (
        source.kind === 'owned' &&
        typeof source.appRoot === 'string' &&
        isAbsolute(source.appRoot)
      )
        loginSnapshot = ownedLogin(value.login.slug, source.appRoot, value.appId, platform);
      else if (
        source.kind === 'git' &&
        (source.content === null || typeof source.content === 'string')
      )
        loginSnapshot = eligibleLogin(value.login.slug, source.content, value.appId, platform);
      else throw invalid();
    }
    const listed = parsePrivateOnScreen(value.privateOnScreen);
    if (!listed) throw invalid();
    return {
      ok: true,
      inputProtocol: 1,
      ...mockProtocol,
      ...inputInventory(value.plan, loginSnapshot, scanned),
      ...(loginSnapshot ? { loginSnapshot } : {}),
      // The CLI sends no plan line towards Jev until this core has shown it knows the list.
      ...(listed.length ? { privateOnScreen: listed.length } : {}),
      ...(mocked
        ? { pendingLines: scanned.pendingLines, ...loginStepKinds(loginSnapshot?.content) }
        : {}),
    };
  }
  if (value.phase !== 'plan-preflight' || value.inputProtocol !== 1) throw invalid();
  const scanned = scanInputs(value.plan, mocked, platform);
  if (
    value.screenContent !== undefined &&
    (value.quotedOnly !== true || !isScreenContent(value.screenContent))
  )
    throw invalid();
  let loginSnapshot: LoginSnapshot | undefined;
  if (value.loginSnapshot !== undefined) {
    const snap = value.loginSnapshot;
    if (
      !isRecord(snap) ||
      typeof snap.slug !== 'string' ||
      (snap.content !== null && typeof snap.content !== 'string') ||
      Object.keys(snap).sort().join(',') !== 'content,slug'
    )
      throw invalid();
    loginSnapshot = eligibleLogin(snap.slug, snap.content, value.appId, platform);
    if (loginSnapshot.content !== snap.content) throw invalid();
  }
  const inventory = inputInventory(value.plan, loginSnapshot, scanned);
  const privacy = new ObservedPrivacy();
  const inputs = new RunInputs(
    value.inputs,
    inventory.requiredInputs,
    privacy,
    inventory.nonSecretInputs,
  );
  // Sent only for a continued Android check whose earlier run saw private text.
  if (
    value.privateHistory !== undefined &&
    (value.privateHistory !== true || platform !== 'android')
  )
    throw invalid();
  // Sent only for an Android check that continues on the kept app.
  if (value.continued !== undefined && (value.continued !== true || platform !== 'android'))
    throw invalid();
  if (value.dryRun !== undefined && value.dryRun !== true) throw invalid();
  const targets = navigationTargets(value.navigationOnly, value.quotedOnly === true);
  if (targets === 'invalid') throw invalid();
  const listed = parsePrivateOnScreen(value.privateOnScreen);
  if (!listed) throw invalid();
  // A phrase line goes to Jev from here, before any screen is read.
  privacy.listTexts(listed);
  if (targets && platform === 'android')
    return { ok: false, code: 'CORE_REFUSED', message: NAVIGATION_ONLY_ANDROID };
  return withInputs(inputs, async () => {
    assertLoginPolicy(loginSnapshot, inputs);
    inputs.assertHashSafe(value.appId as string);
    if (loginSnapshot?.content) inputs.assertHashSafe(loginSnapshot.content);
    const result = await preflightPlan(value.plan as string, judge, {
      quotedOnly: value.quotedOnly === true,
      comparesRequiredApp: value.requiredApp === true,
      withheld: value.privateHistory === true,
      dryRun: value.dryRun === true,
      ...(targets ? { navigationOnly: { targets } } : {}),
    });
    // Decided here, before admission reads the phone, so a plan that acts never reaches the device.
    const physical =
      result.ok && value.physicalIphone === true
        ? physicalPlanRefusal(result.prepared.blocks, targets ? navigationOnly(targets) : undefined)
        : undefined;
    if (physical) return { ok: false, ...physical, jev: result.jev };
    if (result.ok && planHasKeyboardEnter(result.prepared.blocks))
      return { ok: false, ...keyboardEnterRefusal(platform), jev: result.jev };
    if (result.ok && platform === 'ios' && planHasKeyboardHide(result.prepared.blocks))
      return {
        ok: false,
        code: KEYBOARD_PLATFORM_UNSUPPORTED,
        message: HIDE_MESSAGES[KEYBOARD_PLATFORM_UNSUPPORTED],
        jev: result.jev,
      };
    if (result.ok && (platform === 'ios' || value.continued === true)) {
      const restart = planRestartLines(
        value.plan as string,
        platform === 'ios' ? 'ios' : 'continued',
      );
      if (restart.length > 0)
        return {
          ok: false,
          code: 'PLAN_UNPARSEABLE',
          message:
            platform === 'ios'
              ? 'the plan has lines only an Android check can run'
              : 'the plan has lines a check that continues on the kept app cannot run',
          refused: planDiagnostics(restart),
          jev: result.jev,
        };
    }
    if (result.ok && platform === 'android' && value.quotedOnly === true) {
      const hide = planInstalledHideLines(value.plan as string);
      if (hide.length > 0)
        return {
          ok: false,
          code: 'PLAN_UNPARSEABLE',
          message: 'the plan has lines installed-app mode cannot run',
          refused: planDiagnostics(hide),
          jev: result.jev,
        };
    }
    if (
      result.ok &&
      platform === 'android' &&
      result.prepared.blocks.some((block) =>
        block.items.some((item) => item.kind === 'press' && item.double),
      )
    )
      return {
        ok: false,
        code: DOUBLE_TAP_UNSUPPORTED,
        message: DOUBLE_TAP_ANDROID_REFUSAL,
        jev: result.jev,
      };
    const fault = result.ok
      ? requestFaultRefusal(
          result.prepared.blocks,
          platform,
          mocked ? 'mock' : value.quotedOnly === true ? 'installed' : undefined,
        )
      : undefined;
    if (fault) return { ok: false, ...fault, jev: result.jev };
    // Sent only on request: an older CLI refuses a reply key it does not know, and null tells a newer one that
    // this core looked for the line and found none.
    const required = result.ok && value.requiredApp === true ? requiredAppReply(value.plan) : {};
    return {
      ...result,
      inputProtocol: 1,
      ...mockProtocol,
      ...inventory,
      ...required,
      // The CLI starts no device work until this core has shown it knows the setting.
      ...(result.ok && value.screenContent !== undefined
        ? { screenContent: value.screenContent }
        : {}),
      ...(targets ? { navigationOnly: true } : {}),
    };
  });
}
