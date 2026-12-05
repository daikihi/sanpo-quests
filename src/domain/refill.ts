import {
  DIFFICULTY_RANK,
  type GeneratedSession,
  type GeoPoint,
  type QuestEventLog,
  type RefillAction,
  type RefillRecord,
  type ResolvedRule,
  type RuleDefinition,
  type RuleProgressState,
} from './types.ts';
import {
  buildHandoffHint,
  createInitialProgress,
  resolveRule,
} from './generator.ts';
import { calculateTotalScore } from './scorer.ts';

export const EARLY_ADD_PENALTY = -5;
export const EARLY_SWAP_PENALTY = -10;

/**
 * Returns true if the rule is still pending (uncompleted / unhandled) in the session.
 */
export function isRulePending(
  rule: ResolvedRule,
  state?: RuleProgressState,
): boolean {
  if (!state) return true;
  const ev = rule.evaluator;

  switch (ev.kind) {
    case 'manual':
      if (rule.unitBonus > 0) {
        return state.bonusCount === 0;
      }
      return !state.evaluated;
    case 'counter':
      if (ev.targetCount !== undefined) {
        if (ev.perOccurrenceBonus) {
          return state.counterValue < ev.targetCount;
        }
        return state.bonusCount === 0 && state.counterValue < ev.targetCount;
      }
      return !state.evaluated;
    case 'location_check':
      return !state.evaluated;
    case 'session_rule':
      return !state.evaluated;
  }
}

export function countPendingRules(session: GeneratedSession): number {
  return session.rules.filter((rule) =>
    isRulePending(rule, session.progress[rule.ruleId]),
  ).length;
}

export interface RefillCostInfo {
  penalty: number;
  isFreeTier: boolean;
  remainingPending: number;
  hasExistingPenalty: boolean;
}

export function getRefillCost(
  session: GeneratedSession,
  action: RefillAction,
  targetRuleId?: string,
): RefillCostInfo {
  const remainingPending = countPendingRules(session);
  const targetProgress = targetRuleId ? session.progress[targetRuleId] : undefined;
  const hasExistingPenalty = Boolean(
    action === 'swap' &&
      targetProgress &&
      (targetProgress.penaltyCount > 0 || targetProgress.scoreDelta < 0),
  );

  if (action === 'swap') {
    if (hasExistingPenalty) {
      // Anti penalty-evasion: never grant free swap when a penalty has already occurred
      return {
        penalty: EARLY_SWAP_PENALTY,
        isFreeTier: false,
        remainingPending,
        hasExistingPenalty: true,
      };
    }
    const isFreeTier = remainingPending <= 1;
    return {
      penalty: isFreeTier ? 0 : EARLY_SWAP_PENALTY,
      isFreeTier,
      remainingPending,
      hasExistingPenalty: false,
    };
  }

  // action === 'add'
  const isFreeTier = remainingPending <= 1;
  return {
    penalty: isFreeTier ? 0 : EARLY_ADD_PENALTY,
    isFreeTier,
    remainingPending,
    hasExistingPenalty: false,
  };
}

function pickRandom<T>(items: readonly T[], rng: () => number): T | undefined {
  if (items.length === 0) return undefined;
  const idx = Math.floor(Math.min(0.9999999, Math.max(0, rng())) * items.length);
  return items[idx];
}

function hasExclusionConflictWithRules(
  candidate: RuleDefinition,
  activeDefs: readonly RuleDefinition[],
): boolean {
  return activeDefs.some(
    (active) =>
      active.id === candidate.id ||
      candidate.excludes.includes(active.id) ||
      active.excludes.includes(candidate.id),
  );
}

function drawReplacementOrAdditionalRule(
  allRules: readonly RuleDefinition[],
  session: GeneratedSession,
  remainingActiveRules: readonly ResolvedRule[],
  excludeRuleIds: readonly string[],
  recentRuleIds: readonly string[],
  rng: () => number,
): ResolvedRule | null {
  const defMap = new Map(allRules.map((r) => [r.id, r]));
  const excludeSet = new Set(excludeRuleIds);
  const recentSet = new Set(recentRuleIds);

  const activeDefs: RuleDefinition[] = [];
  for (const r of remainingActiveRules) {
    const def = defMap.get(r.ruleId);
    if (def) activeDefs.push(def);
  }
  const activeCategories = new Set(remainingActiveRules.map((r) => r.category));

  const eligible = allRules.filter((candidate) => {
    if (excludeSet.has(candidate.id)) return false;
    if (
      DIFFICULTY_RANK[candidate.minDifficulty] >
      DIFFICULTY_RANK[session.config.difficulty]
    ) {
      return false;
    }
    if (!candidate.supportedModes.includes(session.config.walkMode)) {
      return false;
    }
    if (session.config.excludedCategories.includes(candidate.category)) {
      return false;
    }
    if (hasExclusionConflictWithRules(candidate, activeDefs)) {
      return false;
    }
    return true;
  });

  if (eligible.length === 0) return null;

  const uniqueCategory = eligible.filter(
    (candidate) => !activeCategories.has(candidate.category),
  );
  const freshUniqueCategory = uniqueCategory.filter(
    (candidate) => !recentSet.has(candidate.id),
  );
  const freshAny = eligible.filter((candidate) => !recentSet.has(candidate.id));

  const pool =
    freshUniqueCategory.length > 0
      ? freshUniqueCategory
      : uniqueCategory.length > 0
        ? uniqueCategory
        : freshAny.length > 0
          ? freshAny
          : eligible;

  const picked = pickRandom(pool, rng);
  if (!picked) return null;

  return resolveRule(picked, session.config.difficulty, false);
}

export interface RefillOptions {
  recentRuleIds?: readonly string[];
  point?: GeoPoint;
  nowIso?: string;
  rng?: () => number;
}

export type RefillResult =
  | { ok: true; session: GeneratedSession; record: RefillRecord; addedRule: ResolvedRule }
  | { ok: false; error: string };

export function applyRefillAdd(
  session: GeneratedSession,
  allRules: readonly RuleDefinition[],
  options: RefillOptions = {},
): RefillResult {
  const {
    recentRuleIds = [],
    point,
    nowIso = new Date().toISOString(),
    rng = Math.random,
  } = options;

  const usedIds = [
    ...session.rules.map((r) => r.ruleId),
    ...(session.retiredRules ?? []).map((r) => r.ruleId),
  ];

  const addedRule = drawReplacementOrAdditionalRule(
    allRules,
    session,
    session.rules,
    usedIds,
    recentRuleIds,
    rng,
  );

  if (!addedRule) {
    return {
      ok: false,
      error: 'おかわり可能な新規ルールがこれ以上見つかりませんでした。',
    };
  }

  const cost = getRefillCost(session, 'add');
  const nextRules = [...session.rules, addedRule];
  const nextProgress: Record<string, RuleProgressState> = {
    ...session.progress,
    [addedRule.ruleId]: createInitialProgress(addedRule.ruleId),
  };

  const recordId = `refill-add-${Date.parse(nowIso) || Date.now()}-${nextRules.length}`;
  const record: RefillRecord = {
    id: recordId,
    action: 'add',
    timestamp: nowIso,
    addedRuleId: addedRule.ruleId,
    addedRuleTitle: addedRule.title,
    penaltyApplied: cost.penalty,
    remainingPendingBefore: cost.remainingPending,
    point,
  };

  const eventLog: QuestEventLog = {
    id: `ev-${recordId}`,
    kind: 'refill_add',
    timestamp: nowIso,
    ruleId: addedRule.ruleId,
    ruleTitle: addedRule.title,
    scoreDelta: cost.penalty,
    detail:
      cost.penalty < 0
        ? `おかわり追加: 「${addedRule.title}」 (早期追加コスト ${cost.penalty}pt)`
        : `おかわり追加: 「${addedRule.title}」 (残り${cost.remainingPending}枠・ペナルティなし)`,
    point,
  };

  const nextRefillPenaltyTotal = (session.refillPenaltyTotal ?? 0) + cost.penalty;
  const totalScore = calculateTotalScore(
    session.baseScore,
    nextProgress,
    nextRefillPenaltyTotal,
  );

  const nextSession: GeneratedSession = {
    ...session,
    rules: nextRules,
    progress: nextProgress,
    refillHistory: [...(session.refillHistory ?? []), record],
    refillPenaltyTotal: nextRefillPenaltyTotal,
    eventLogs: [...(session.eventLogs ?? []), eventLog],
    totalScore,
    handoffHint: buildHandoffHint(session.config, nextRules, totalScore),
  };

  return { ok: true, session: nextSession, record, addedRule };
}

export function applyRefillSwap(
  session: GeneratedSession,
  allRules: readonly RuleDefinition[],
  targetRuleId: string,
  options: RefillOptions = {},
): RefillResult {
  const {
    recentRuleIds = [],
    point,
    nowIso = new Date().toISOString(),
    rng = Math.random,
  } = options;

  const targetIndex = session.rules.findIndex((r) => r.ruleId === targetRuleId);
  if (targetIndex < 0) {
    return { ok: false, error: '入れ替え対象のルールが見つかりません。' };
  }

  const targetRule = session.rules[targetIndex];
  const targetProgress = session.progress[targetRule.ruleId];

  if (!isRulePending(targetRule, targetProgress)) {
    return {
      ok: false,
      error: '達成済み・処理済みのルールは入れ替えできません。',
    };
  }

  const remainingActive = session.rules.filter((_, idx) => idx !== targetIndex);
  const usedIds = [
    ...session.rules.map((r) => r.ruleId),
    ...(session.retiredRules ?? []).map((r) => r.ruleId),
  ];

  const addedRule = drawReplacementOrAdditionalRule(
    allRules,
    session,
    remainingActive,
    usedIds,
    recentRuleIds,
    rng,
  );

  if (!addedRule) {
    return {
      ok: false,
      error: '入れ替え先となる新規ルールが見つかりませんでした。',
    };
  }

  const cost = getRefillCost(session, 'swap', targetRuleId);
  const nextRules = session.rules.map((r, idx) =>
    idx === targetIndex ? addedRule : r,
  );

  // Preserve targetRule's progress (and any existing penalties) permanently by moving targetRule to retiredRules
  const existingRetired = session.retiredRules ?? [];
  const nextRetired = existingRetired.some((r) => r.ruleId === targetRule.ruleId)
    ? existingRetired
    : [...existingRetired, targetRule];

  const nextProgress: Record<string, RuleProgressState> = {
    ...session.progress,
    [addedRule.ruleId]: createInitialProgress(addedRule.ruleId),
  };

  const recordId = `refill-swap-${Date.parse(nowIso) || Date.now()}-${nextRetired.length}`;
  const record: RefillRecord = {
    id: recordId,
    action: 'swap',
    timestamp: nowIso,
    addedRuleId: addedRule.ruleId,
    addedRuleTitle: addedRule.title,
    replacedRuleId: targetRule.ruleId,
    replacedRuleTitle: targetRule.title,
    penaltyApplied: cost.penalty,
    remainingPendingBefore: cost.remainingPending,
    point,
  };

  const detailSuffix = cost.hasExistingPenalty
    ? ` (減点保持＋入れ替えコスト ${cost.penalty}pt)`
    : cost.penalty < 0
      ? ` (早期入れ替えコスト ${cost.penalty}pt)`
      : ' (残り1枠優遇・ペナルティなし)';

  const eventLog: QuestEventLog = {
    id: `ev-${recordId}`,
    kind: 'refill_swap',
    timestamp: nowIso,
    ruleId: addedRule.ruleId,
    ruleTitle: addedRule.title,
    scoreDelta: cost.penalty,
    detail: `おかわり入れ替え: 「${targetRule.title}」→「${addedRule.title}」${detailSuffix}`,
    point,
  };

  const nextRefillPenaltyTotal = (session.refillPenaltyTotal ?? 0) + cost.penalty;
  const totalScore = calculateTotalScore(
    session.baseScore,
    nextProgress,
    nextRefillPenaltyTotal,
  );

  const nextSession: GeneratedSession = {
    ...session,
    rules: nextRules,
    retiredRules: nextRetired,
    progress: nextProgress,
    refillHistory: [...(session.refillHistory ?? []), record],
    refillPenaltyTotal: nextRefillPenaltyTotal,
    eventLogs: [...(session.eventLogs ?? []), eventLog],
    totalScore,
    handoffHint: buildHandoffHint(session.config, nextRules, totalScore),
  };

  return { ok: true, session: nextSession, record, addedRule };
}
