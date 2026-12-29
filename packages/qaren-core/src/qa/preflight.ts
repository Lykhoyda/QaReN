import {
  PLAN_NOT_NAVIGATION_ONLY,
  PLAN_NOT_NAVIGATION_ONLY_MESSAGE,
  navigationOnly,
  navigationOnlyRefusals,
} from './interaction-policy.js';
import { type Judge, JevError, validateAnswer } from './questions.js';
import { type JevRollup, summarizeJev } from './ledger.js';
import {
  type PreparedPlan,
  type RefusedLine,
  type PlanDiagnostic,
  planDiagnostics,
  parsePlan,
  parsePlanOffline,
  parsePlanWithJev,
  planJevLines,
  planWithheldLines,
  planNeedsJev,
  planLinkRefusals,
  planAppLineFaults,
  planPersonLines,
  planRequestFixtures,
  preparePlan,
} from './plan.js';

export type PreflightResult =
  | {
      ok: true;
      prepared: PreparedPlan;
      jev: JevRollup;
      jevRequired: boolean;
      // A dry run's answer for a plan with lines the model would have to read: their line numbers.
      modelLines?: number[];
    }
  | {
      ok: false;
      code:
        | 'JEV_UNREACHABLE'
        | 'JEV_WITHHELD'
        | 'PLAN_UNPARSEABLE'
        | typeof PLAN_NOT_NAVIGATION_ONLY;
      message: string;
      refused?: PlanDiagnostic[];
      jev: JevRollup;
    };

const unparseable = (refused: RefusedLine[], judge: Judge): PreflightResult => ({
  ok: false,
  code: 'PLAN_UNPARSEABLE',
  message: 'the plan does not parse',
  refused: planDiagnostics(refused),
  jev: summarizeJev(judge.calls),
});

// Quoted targets and literal checks resolve without a model, so only other plans probe Jev first.
export async function preflightPlan(
  markdown: string,
  judge: Judge,
  options: {
    quotedOnly?: boolean;
    comparesRequiredApp?: boolean;
    navigationOnly?: { targets: readonly string[] };
    withheld?: boolean;
    dryRun?: boolean;
  } = {},
): Promise<PreflightResult> {
  if (options.navigationOnly && !options.quotedOnly)
    throw new Error('navigation-only preflight needs quoted lines only');
  const appLineFaults = planAppLineFaults(markdown, {
    installedApp: options.quotedOnly === true,
    compares: options.comparesRequiredApp === true,
  });
  if (appLineFaults.length > 0) return unparseable(appLineFaults, judge);
  // A screen filled from a fixture never reaches the model, so such a plan is refused before Jev is asked anything.
  const answered = planRequestFixtures(markdown).length > 0;
  if (options.quotedOnly || answered) {
    const lines = planJevLines(markdown, answered && !options.quotedOnly);
    if (lines.length > 0)
      return {
        ok: false,
        code: 'PLAN_UNPARSEABLE',
        message: 'the plan has lines that need the model',
        refused: planDiagnostics(lines),
        jev: summarizeJev(judge.calls),
      };
  }
  if (!options.quotedOnly) {
    const lines = planPersonLines(markdown);
    if (lines.length > 0) return unparseable(lines, judge);
  }
  // The walk would refuse these lines at their first question, so a plan with any of them never reaches a device,
  // and neither the probe nor the plan's classification is sent.
  if (options.withheld) {
    const lines = planWithheldLines(markdown);
    if (lines.length > 0)
      return {
        ok: false,
        code: 'JEV_WITHHELD',
        message: new JevError('JEV_WITHHELD').message,
        refused: planDiagnostics(lines),
        jev: summarizeJev(judge.calls),
      };
  }
  if (!planNeedsJev(markdown)) {
    const parsed = parsePlan(markdown);
    if (parsed.refused) return unparseable(parsed.refused, judge);
    const outside = options.navigationOnly
      ? navigationOnlyRefusals(parsed.blocks, navigationOnly(options.navigationOnly.targets))
      : [];
    if (outside.length > 0)
      return {
        ok: false,
        code: PLAN_NOT_NAVIGATION_ONLY,
        message: PLAN_NOT_NAVIGATION_ONLY_MESSAGE,
        refused: planDiagnostics(outside),
        jev: summarizeJev(judge.calls),
      };
    return {
      ok: true,
      prepared: preparePlan(markdown, parsed.blocks),
      jev: summarizeJev(judge.calls),
      jevRequired: false,
    };
  }
  const links = planLinkRefusals(markdown);
  if (links.length > 0) return unparseable(links, judge);
  if (options.dryRun) {
    const parsed = parsePlanOffline(markdown);
    if (parsed.refused) return unparseable(parsed.refused, judge);
    return {
      ok: true,
      prepared: preparePlan(markdown, parsed.blocks),
      jev: summarizeJev(judge.calls),
      jevRequired: true,
      modelLines: planJevLines(markdown).map(({ line }) => line),
    };
  }
  try {
    const question = { type: 'noul' as const, instructions: 'The readiness marker is ready.' };
    const answers = await judge.ask({ readiness: 'ready' }, { preflight: question }, 'preflight');
    const answer = validateAnswer(question, answers.preflight);
    if (answer.type !== 'noul' || answer.noul < 0.7) throw new JevError('JEV_RESPONSE_INVALID');
    const parsed = await parsePlanWithJev(markdown, judge);
    if (parsed.refused) return unparseable(parsed.refused, judge);
    return {
      ok: true,
      prepared: preparePlan(markdown, parsed.blocks),
      jev: summarizeJev(judge.calls),
      jevRequired: true,
    };
  } catch (error) {
    if (!(error instanceof JevError)) throw error;
    return {
      ok: false,
      code: 'JEV_UNREACHABLE',
      message: error.message,
      jev: summarizeJev(judge.calls),
    };
  }
}
