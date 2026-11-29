import {
  DIFFICULTY_WEIGHTS,
  type Difficulty,
  type ResolvedRule,
  type RuleProgressState,
} from './types.ts';

export const DEFAULT_BASE_SCORE = 100;

export function calculateUnitBonus(
  baseBonus: number,
  difficulty: Difficulty,
): number {
  const positiveBase = Math.max(0, baseBonus);
  if (positiveBase === 0) return 0;
  return Math.round(positiveBase * DIFFICULTY_WEIGHTS[difficulty].bonus);
}

export function calculateUnitPenalty(
  basePenalty: number,
  difficulty: Difficulty,
): number {
  const absPenalty = Math.abs(basePenalty);
  if (absPenalty === 0) return 0;
  return -Math.round(absPenalty * DIFFICULTY_WEIGHTS[difficulty].penalty);
}

export function calculateTotalScore(
  baseScore: number,
  progress: Record<string, RuleProgressState> | readonly RuleProgressState[],
  refillPenaltyTotal = 0,
): number {
  const entries = Array.isArray(progress)
    ? progress
    : Object.values(progress);
  const deltaSum = entries.reduce((sum, item) => sum + item.scoreDelta, 0);
  return baseScore + deltaSum + refillPenaltyTotal;
}

export interface PerRuleScoreSummary {
  ruleId: string;
  title: string;
  unitBonus: number;
  unitPenalty: number;
  bonusCount: number;
  penaltyCount: number;
  bonusPoints: number;
  penaltyPoints: number;
  scoreDelta: number;
  retired: boolean;
}

export interface ScoreBreakdown {
  baseScore: number;
  totalBonus: number;
  totalPenalty: number;
  refillPenaltyTotal: number;
  netDelta: number;
  totalScore: number;
  perRule: PerRuleScoreSummary[];
}

export interface SummarizeScoreOptions {
  retiredRules?: readonly ResolvedRule[];
  refillPenaltyTotal?: number;
}

export function summarizeScoreBreakdown(
  baseScore: number,
  rules: readonly ResolvedRule[],
  progress: Record<string, RuleProgressState>,
  options?: SummarizeScoreOptions,
): ScoreBreakdown {
  const retiredRules = options?.retiredRules ?? [];
  const refillPenaltyTotal = options?.refillPenaltyTotal ?? 0;

  let totalBonus = 0;
  let totalPenalty = refillPenaltyTotal;

  const mapRule = (rule: ResolvedRule, retired: boolean): PerRuleScoreSummary => {
    const state = progress[rule.ruleId];
    const bonusCount = state ? state.bonusCount : 0;
    const penaltyCount = state ? state.penaltyCount : 0;
    const bonusPoints = bonusCount * rule.unitBonus;
    const penaltyPoints = penaltyCount * rule.unitPenalty;
    const scoreDelta = state ? state.scoreDelta : 0;
    totalBonus += bonusPoints;
    totalPenalty += penaltyPoints;
    return {
      ruleId: rule.ruleId,
      title: rule.title,
      unitBonus: rule.unitBonus,
      unitPenalty: rule.unitPenalty,
      bonusCount,
      penaltyCount,
      bonusPoints,
      penaltyPoints,
      scoreDelta,
      retired,
    };
  };

  const perRule: PerRuleScoreSummary[] = [
    ...rules.map((rule) => mapRule(rule, false)),
    ...retiredRules.map((rule) => mapRule(rule, true)),
  ];

  const ruleDeltaSum = perRule.reduce((sum, item) => sum + item.scoreDelta, 0);
  const netDelta = ruleDeltaSum + refillPenaltyTotal;

  return {
    baseScore,
    totalBonus,
    totalPenalty,
    refillPenaltyTotal,
    netDelta,
    totalScore: baseScore + netDelta,
    perRule,
  };
}

function formatSignedPt(points: number): string {
  return points > 0 ? `+${points}pt` : `${points}pt`;
}

/**
 * Formats a concise score breakdown for a single rule, highlighting multi-hit totals
 * such as "+25pt × 2 = +50pt" or "-20pt × 2 = -40pt".
 */
export function formatRuleScoreSummary(
  rule: Pick<ResolvedRule, 'unitBonus' | 'unitPenalty'>,
  state?: Pick<RuleProgressState, 'bonusCount' | 'penaltyCount' | 'scoreDelta'>,
): string {
  if (!state) return '0pt';
  const { bonusCount, penaltyCount, scoreDelta } = state;

  if (bonusCount === 0 && penaltyCount === 0) {
    return formatSignedPt(scoreDelta);
  }

  if (bonusCount > 0 && penaltyCount === 0) {
    if (bonusCount === 1) {
      return formatSignedPt(scoreDelta);
    }
    return `${formatSignedPt(rule.unitBonus)} × ${bonusCount} = ${formatSignedPt(scoreDelta)}`;
  }

  if (penaltyCount > 0 && bonusCount === 0) {
    if (penaltyCount === 1) {
      return formatSignedPt(scoreDelta);
    }
    return `${formatSignedPt(rule.unitPenalty)} × ${penaltyCount} = ${formatSignedPt(scoreDelta)}`;
  }

  // Hybrid: both bonus and penalty occurred
  const bonusPart =
    bonusCount > 1
      ? `${formatSignedPt(rule.unitBonus)} × ${bonusCount}`
      : formatSignedPt(rule.unitBonus);
  const penaltyPart =
    penaltyCount > 1
      ? `${formatSignedPt(rule.unitPenalty)} × ${penaltyCount}`
      : formatSignedPt(rule.unitPenalty);

  return `${bonusPart} / ${penaltyPart} = ${formatSignedPt(scoreDelta)}`;
}
