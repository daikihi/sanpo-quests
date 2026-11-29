import { describe, expect, it } from 'vitest';
import rulesJson from '../src/data/rules.json';
import {
  createGeneratedSession,
  createInitialProgress,
  resolveRule,
} from '../src/domain/generator.ts';
import { evaluateRuleEvent } from '../src/domain/evaluator.ts';
import {
  EARLY_ADD_PENALTY,
  EARLY_SWAP_PENALTY,
  applyRefillAdd,
  applyRefillSwap,
  countPendingRules,
  getRefillCost,
} from '../src/domain/refill.ts';
import { calculateTotalScore, summarizeScoreBreakdown } from '../src/domain/scorer.ts';
import type { GeneratedSession, RuleDefinition } from '../src/domain/types.ts';

const ALL_RULES = rulesJson as RuleDefinition[];

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function createTwoRuleSession(): GeneratedSession {
  const bakery = ALL_RULES.find((r) => r.id === 'waypoint-bakery-stop')!;
  const park = ALL_RULES.find((r) => r.id === 'waypoint-park-bench')!;
  const session = createGeneratedSession([bakery, park], {
    id: 'refill-test-session',
    config: {
      ruleCount: 2,
      difficulty: 'standard',
      revealMode: 'open',
      walkMode: 'solo',
      excludedCategories: [],
    },
    nowIso: '2026-11-29T01:00:00.000Z',
    rng: createSeededRng(1),
  });
  return { ...session, status: 'active', startedAt: '2026-11-29T01:00:00.000Z' };
}

describe('refill (Add / Swap) rules', () => {
  it('charges early add penalty when >= 2 pending quests remain, and free when <= 1 pending', () => {
    let session = createTwoRuleSession();
    expect(countPendingRules(session)).toBe(2);

    const earlyCost = getRefillCost(session, 'add');
    expect(earlyCost.penalty).toBe(EARLY_ADD_PENALTY);
    expect(earlyCost.isFreeTier).toBe(false);

    const addRes = applyRefillAdd(session, ALL_RULES, {
      point: { lat: 35.68, lng: 139.76 },
      nowIso: '2026-11-29T01:15:00.000Z',
      rng: createSeededRng(10),
    });
    expect(addRes.ok).toBe(true);
    if (!addRes.ok) return;

    expect(addRes.session.rules).toHaveLength(3);
    expect(addRes.record.penaltyApplied).toBe(EARLY_ADD_PENALTY);
    expect(addRes.session.refillPenaltyTotal).toBe(EARLY_ADD_PENALTY);
    expect(addRes.session.totalScore).toBe(100 + EARLY_ADD_PENALTY);
    expect(addRes.session.eventLogs).toHaveLength(1);
    expect(addRes.session.eventLogs[0].kind).toBe('refill_add');
    expect(addRes.session.eventLogs[0].point).toEqual({ lat: 35.68, lng: 139.76 });

    // Complete 2 of the 3 rules so only 1 pending remains -> free add
    session = addRes.session;
    for (const rule of session.rules.slice(0, 2)) {
      const updated = evaluateRuleEvent(rule, session.progress[rule.ruleId], {
        type: 'MARK_BONUS',
      });
      session = {
        ...session,
        progress: { ...session.progress, [rule.ruleId]: updated },
      };
    }
    expect(countPendingRules(session)).toBe(1);
    expect(getRefillCost(session, 'add').penalty).toBe(0);
  });

  it('allows penalty-free swap when exactly 1 pending quest remains', () => {
    let session = createTwoRuleSession();
    const firstRule = session.rules[0];
    const secondRule = session.rules[1];

    // Complete first rule -> only secondRule remains pending
    const doneProgress = evaluateRuleEvent(
      firstRule,
      session.progress[firstRule.ruleId],
      { type: 'MARK_BONUS' },
    );
    session = {
      ...session,
      progress: { ...session.progress, [firstRule.ruleId]: doneProgress },
      totalScore: calculateTotalScore(session.baseScore, {
        ...session.progress,
        [firstRule.ruleId]: doneProgress,
      }),
    };

    expect(countPendingRules(session)).toBe(1);
    const cost = getRefillCost(session, 'swap', secondRule.ruleId);
    expect(cost.penalty).toBe(0);
    expect(cost.isFreeTier).toBe(true);

    const swapRes = applyRefillSwap(session, ALL_RULES, secondRule.ruleId, {
      point: { lat: 35.69, lng: 139.75 },
      nowIso: '2026-11-29T01:30:00.000Z',
      rng: createSeededRng(20),
    });
    expect(swapRes.ok).toBe(true);
    if (!swapRes.ok) return;

    expect(swapRes.record.penaltyApplied).toBe(0);
    expect(swapRes.record.replacedRuleId).toBe(secondRule.ruleId);
    expect(swapRes.addedRule.ruleId).not.toBe(secondRule.ruleId);
    expect(swapRes.addedRule.ruleId).not.toBe(firstRule.ruleId);
    expect(swapRes.session.rules).toHaveLength(2);
    expect(swapRes.session.retiredRules.map((r) => r.ruleId)).toContain(
      secondRule.ruleId,
    );
    expect(swapRes.session.totalScore).toBe(session.totalScore);
    expect(swapRes.session.eventLogs[0].kind).toBe('refill_swap');
    expect(swapRes.session.eventLogs[0].point).toEqual({ lat: 35.69, lng: 139.75 });
  });

  it('charges early swap penalty when >= 2 pending quests remain', () => {
    const session = createTwoRuleSession();
    const target = session.rules[0];
    const cost = getRefillCost(session, 'swap', target.ruleId);
    expect(cost.penalty).toBe(EARLY_SWAP_PENALTY);

    const swapRes = applyRefillSwap(session, ALL_RULES, target.ruleId, {
      rng: createSeededRng(33),
    });
    expect(swapRes.ok).toBe(true);
    if (!swapRes.ok) return;

    expect(swapRes.record.penaltyApplied).toBe(EARLY_SWAP_PENALTY);
    expect(swapRes.session.totalScore).toBe(100 + EARLY_SWAP_PENALTY);
  });

  it('prevents penalty evasion: preserves occurred penalties and blocks free swap on penalized rule', () => {
    const noMainRoad = ALL_RULES.find((r) => r.id === 'route-no-main-road')!;
    const session0 = createGeneratedSession([noMainRoad], {
      id: 'penalty-evasion-test',
      config: {
        ruleCount: 1,
        difficulty: 'standard',
        revealMode: 'open',
        walkMode: 'solo',
        excludedCategories: [],
      },
      nowIso: '2026-11-29T01:00:00.000Z',
    });

    // Incur a -20pt penalty on the sole remaining rule
    const penalizedProgress = evaluateRuleEvent(
      session0.rules[0],
      session0.progress[noMainRoad.id],
      { type: 'MARK_PENALTY' },
    );
    const session: GeneratedSession = {
      ...session0,
      status: 'active',
      progress: { [noMainRoad.id]: penalizedProgress },
      totalScore: 80,
    };

    expect(countPendingRules(session)).toBe(1);
    const cost = getRefillCost(session, 'swap', noMainRoad.id);
    expect(cost.hasExistingPenalty).toBe(true);
    expect(cost.penalty).toBe(EARLY_SWAP_PENALTY); // No free swap!

    const swapRes = applyRefillSwap(session, ALL_RULES, noMainRoad.id, {
      rng: createSeededRng(42),
    });
    expect(swapRes.ok).toBe(true);
    if (!swapRes.ok) return;

    // Preserved -20pt penalty + -10pt swap penalty = 70pt
    expect(swapRes.session.progress[noMainRoad.id].penaltyCount).toBe(1);
    expect(swapRes.session.progress[noMainRoad.id].scoreDelta).toBe(-20);
    expect(swapRes.session.retiredRules.map((r) => r.ruleId)).toContain(noMainRoad.id);
    expect(swapRes.session.totalScore).toBe(70);

    const breakdown = summarizeScoreBreakdown(
      swapRes.session.baseScore,
      swapRes.session.rules,
      swapRes.session.progress,
      {
        retiredRules: swapRes.session.retiredRules,
        refillPenaltyTotal: swapRes.session.refillPenaltyTotal,
      },
    );
    expect(breakdown.totalScore).toBe(70);
    expect(breakdown.refillPenaltyTotal).toBe(EARLY_SWAP_PENALTY);
  });

  it('rejects swapping an already completed rule', () => {
    let session = createTwoRuleSession();
    const target = session.rules[0];
    session = {
      ...session,
      progress: {
        ...session.progress,
        [target.ruleId]: evaluateRuleEvent(target, session.progress[target.ruleId], {
          type: 'MARK_BONUS',
        }),
      },
    };

    const swapRes = applyRefillSwap(session, ALL_RULES, target.ruleId);
    expect(swapRes.ok).toBe(false);
  });
});

describe('distance-tiered license plate rules', () => {
  it('defines regional (+15pt) and far/island (+35pt) rules with difficulty weights and max caps', () => {
    const regional = ALL_RULES.find(
      (r) => r.id === 'pace-license-plate-regional',
    );
    const farIsland = ALL_RULES.find(
      (r) => r.id === 'pace-license-plate-far-island',
    );

    expect(regional).toBeDefined();
    expect(farIsland).toBeDefined();
    expect(regional!.baseBonus).toBe(15);
    expect(farIsland!.baseBonus).toBe(35);

    // Difficulty scaling checks
    expect(resolveRule(regional!, 'light').unitBonus).toBe(12); // 15 * 0.8
    expect(resolveRule(regional!, 'standard').unitBonus).toBe(15);
    expect(resolveRule(regional!, 'hard').unitBonus).toBe(21); // 15 * 1.4

    expect(resolveRule(farIsland!, 'light').unitBonus).toBe(28); // 35 * 0.8
    expect(resolveRule(farIsland!, 'standard').unitBonus).toBe(35);
    expect(resolveRule(farIsland!, 'hard').unitBonus).toBe(49); // 35 * 1.4

    // Max bonus cap enforcement on farIsland (max 2)
    const resolvedFar = resolveRule(farIsland!, 'standard');
    let state = createInitialProgress(resolvedFar.ruleId);
    state = evaluateRuleEvent(resolvedFar, state, { type: 'MARK_BONUS' });
    state = evaluateRuleEvent(resolvedFar, state, { type: 'MARK_BONUS' });
    state = evaluateRuleEvent(resolvedFar, state, { type: 'MARK_BONUS' });
    expect(state.bonusCount).toBe(2);
    expect(state.scoreDelta).toBe(70);
  });
});
