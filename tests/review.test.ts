import { describe, expect, it } from 'vitest';
import rulesJson from '../src/data/rules.json';
import { createGeneratedSession } from '../src/domain/generator.ts';
import { formatRuleScoreSummary } from '../src/domain/scorer.ts';
import {
  appendTrackPointToSession,
  recordMemoEventInSession,
  recordRuleEventInSession,
} from '../src/domain/track.ts';
import type { RuleDefinition } from '../src/domain/types.ts';
import { formatWalkMemoText } from '../src/storage/localStore.ts';
import { buildReviewTimeline } from '../src/ui/resultView.ts';

const ALL_RULES = rulesJson as RuleDefinition[];

describe('multi-hit rule score summary', () => {
  it('formats single-hit, multi-hit bonus, multi-hit penalty, and hybrid summaries clearly', () => {
    expect(
      formatRuleScoreSummary(
        { unitBonus: 25, unitPenalty: 0 },
        { bonusCount: 0, penaltyCount: 0, scoreDelta: 0 },
      ),
    ).toBe('0pt');

    expect(
      formatRuleScoreSummary(
        { unitBonus: 25, unitPenalty: 0 },
        { bonusCount: 1, penaltyCount: 0, scoreDelta: 25 },
      ),
    ).toBe('+25pt');

    expect(
      formatRuleScoreSummary(
        { unitBonus: 25, unitPenalty: 0 },
        { bonusCount: 2, penaltyCount: 0, scoreDelta: 50 },
      ),
    ).toBe('+25pt × 2 = +50pt');

    expect(
      formatRuleScoreSummary(
        { unitBonus: 0, unitPenalty: -20 },
        { bonusCount: 0, penaltyCount: 3, scoreDelta: -60 },
      ),
    ).toBe('-20pt × 3 = -60pt');

    expect(
      formatRuleScoreSummary(
        { unitBonus: 35, unitPenalty: -20 },
        { bonusCount: 1, penaltyCount: 2, scoreDelta: -5 },
      ),
    ).toBe('+35pt / -20pt × 2 = -5pt');
  });
});

describe('walk review timeline & walk memo formatting', () => {
  it('builds chronological timeline from eventLogs with coordinates and formats multi-hit walk memo', () => {
    const bakery = ALL_RULES.find((r) => r.id === 'waypoint-bakery-stop')!;
    let session = createGeneratedSession([bakery], {
      id: 'review-test-1',
      config: {
        ruleCount: 1,
        difficulty: 'standard',
        revealMode: 'open',
        walkMode: 'solo',
        excludedCategories: [],
      },
      nowIso: '2026-11-29T01:00:00.000Z',
    });

    session = appendTrackPointToSession(
      session,
      { lat: 35.6812, lng: 139.7671 },
      { timestamp: '2026-11-29T01:00:00.000Z' },
    ).session;
    session = recordRuleEventInSession(session, bakery.id, {
      type: 'MARK_BONUS',
      timestamp: '2026-11-29T01:15:00.000Z',
      point: { lat: 35.683, lng: 139.768 },
    });
    session = recordMemoEventInSession(session, '焼きカレーパンが絶品', {
      timestamp: '2026-11-29T01:20:00.000Z',
      point: { lat: 35.684, lng: 139.769 },
    });
    session = recordRuleEventInSession(session, bakery.id, {
      type: 'MARK_BONUS',
      timestamp: '2026-11-29T01:40:00.000Z',
      point: { lat: 35.687, lng: 139.77 },
    });

    const timeline = buildReviewTimeline(session);
    expect(timeline).toHaveLength(3);
    expect(timeline.map((e) => e.kind)).toEqual(['bonus', 'memo', 'bonus']);
    expect(timeline.every((e) => Boolean(e.point))).toBe(true);

    const memoText = formatWalkMemoText(session);
    expect(memoText).toContain('+25pt × 2 = +50pt');
    expect(memoText).toContain('徒歩距離:');
  });

  it('synthesizes timeline gracefully for legacy v0.1 sessions without eventLogs', () => {
    const bakery = ALL_RULES.find((r) => r.id === 'waypoint-bakery-stop')!;
    let session = createGeneratedSession([bakery], {
      id: 'legacy-review-1',
      config: {
        ruleCount: 1,
        difficulty: 'standard',
        revealMode: 'open',
        walkMode: 'solo',
        excludedCategories: [],
      },
      nowIso: '2026-11-28T01:00:00.000Z',
    });
    session = recordRuleEventInSession(session, bakery.id, {
      type: 'MARK_BONUS',
      timestamp: '2026-11-28T01:15:00.000Z',
    });
    // Simulate a legacy session with empty eventLogs
    const legacyLike = { ...session, eventLogs: [] };

    const timeline = buildReviewTimeline(legacyLike);
    expect(timeline).toHaveLength(1);
    expect(timeline[0].kind).toBe('bonus');
    expect(timeline[0].scoreDelta).toBe(25);
  });
});
