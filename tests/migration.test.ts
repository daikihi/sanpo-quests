import { describe, expect, it } from 'vitest';
import rulesJson from '../src/data/rules.json';
import { resolveRule } from '../src/domain/generator.ts';
import type { RuleDefinition } from '../src/domain/types.ts';
import { migrateSessionObject } from '../src/storage/migration.ts';
import {
  STORAGE_KEYS,
  createMemoryStorage,
  loadActiveSession,
  loadSessionHistory,
} from '../src/storage/localStore.ts';

const ALL_RULES = rulesJson as RuleDefinition[];

function createLegacyV01Payload() {
  const bakery = resolveRule(
    ALL_RULES.find((r) => r.id === 'waypoint-bakery-stop')!,
    'standard',
  );
  return {
    id: 'legacy-v01-session',
    schemaVersion: 1,
    createdAt: '2026-11-28T03:00:00.000Z',
    startedAt: '2026-11-28T03:05:00.000Z',
    completedAt: '2026-11-28T04:00:00.000Z',
    status: 'completed',
    config: {
      ruleCount: 1,
      difficulty: 'standard',
      revealMode: 'open',
      walkMode: 'solo',
      excludedCategories: [],
    },
    baseScore: 100,
    rules: [bakery],
    progress: {
      [bakery.ruleId]: {
        ruleId: bakery.ruleId,
        bonusCount: 2,
        penaltyCount: 0,
        counterValue: 0,
        scoreDelta: 50,
        evaluated: true,
        lastCheckDetail: 'パン屋に立ち寄った (+25pt)',
        history: [
          {
            type: 'MARK_BONUS',
            timestamp: '2026-11-28T03:20:00.000Z',
            bonusApplied: 1,
            penaltyApplied: 0,
            counterDelta: 0,
            scoreDelta: 25,
            detail: 'パン屋に立ち寄った (+25pt)',
          },
          {
            type: 'MARK_BONUS',
            timestamp: '2026-11-28T03:45:00.000Z',
            bonusApplied: 1,
            penaltyApplied: 0,
            counterDelta: 0,
            scoreDelta: 25,
            detail: 'パン屋に立ち寄った (+25pt)',
          },
        ],
      },
    },
    memo: 'v0.1 の実戦ウォーク記録',
    totalScore: 150,
    // Note: track, totalDistanceMeters, warpSegments, eventLogs, refillHistory, refillPenaltyTotal, retiredRules are all absent!
  };
}

describe('v0.1 -> v0.2 safe nullable/skip migration', () => {
  it('safely defaults missing v0.2 fields when loading a v0.1 session', () => {
    const legacy = createLegacyV01Payload();
    const res = migrateSessionObject(legacy);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const s = res.session;
    expect(s.id).toBe('legacy-v01-session');
    expect(s.schemaVersion).toBe(2);
    expect(s.totalScore).toBe(150);
    expect(s.memo).toBe('v0.1 の実戦ウォーク記録');
    expect(s.track).toEqual([]);
    expect(s.totalDistanceMeters).toBe(0);
    expect(s.warpSegments).toEqual([]);
    expect(s.eventLogs).toEqual([]);
    expect(s.refillHistory).toEqual([]);
    expect(s.refillPenaltyTotal).toBe(0);
    expect(s.retiredRules).toEqual([]);
    expect(s.progress['waypoint-bakery-stop'].bonusCount).toBe(2);
  });

  it('skips malformed items in optional v0.2 arrays instead of throwing or failing', () => {
    const dirty = {
      ...createLegacyV01Payload(),
      track: [
        { lat: 35.68, lng: 139.76, timestamp: '2026-11-28T03:10:00Z', segmentIndex: 0 },
        { lat: 'bad', lng: 139.76 }, // invalid -> skipped
        null, // invalid -> skipped
        { lat: 999, lng: 139.76 }, // out of range -> skipped
      ],
      eventLogs: [
        {
          id: 'ev-1',
          kind: 'bonus',
          timestamp: '2026-11-28T03:20:00Z',
          scoreDelta: 25,
          detail: 'valid event',
          point: { lat: 35.68, lng: 139.76 },
        },
        { id: 'ev-bad', kind: 'unknown_kind' }, // invalid -> skipped
        'corrupt', // invalid -> skipped
      ],
      warpSegments: [
        {
          id: 'w-1',
          timestamp: '2026-11-28T03:30:00Z',
          fromSegmentIndex: 0,
          toSegmentIndex: 1,
          label: '渋谷→新宿',
          source: 'user',
        },
        { bad: true }, // invalid -> skipped
      ],
      refillHistory: [
        {
          id: 'r-1',
          action: 'add',
          timestamp: '2026-11-28T03:40:00Z',
          addedRuleId: 'waypoint-park-bench',
          addedRuleTitle: '公園のベンチで5分ひと息つく',
          penaltyApplied: -5,
          remainingPendingBefore: 2,
        },
        null,
      ],
      retiredRules: [{ invalid: true }],
    };

    const res = migrateSessionObject(dirty);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.session.track).toHaveLength(1);
    expect(res.session.eventLogs).toHaveLength(1);
    expect(res.session.warpSegments).toHaveLength(1);
    expect(res.session.refillHistory).toHaveLength(1);
    expect(res.session.retiredRules).toHaveLength(0);
    // refillPenaltyTotal derived from refillHistory (-5) when missing
    expect(res.session.refillPenaltyTotal).toBe(-5);
    expect(res.session.totalScore).toBe(145);
  });

  it('loads v0.1 payloads directly from localStorage for both active session and history', () => {
    const storage = createMemoryStorage();
    const legacy = createLegacyV01Payload();
    storage.setItem(
      STORAGE_KEYS.ACTIVE_SESSION,
      JSON.stringify({ ...legacy, status: 'active' }),
    );
    storage.setItem(STORAGE_KEYS.SESSION_HISTORY, JSON.stringify([legacy]));

    const active = loadActiveSession(storage);
    expect(active).not.toBeNull();
    expect(active?.track).toEqual([]);
    expect(active?.eventLogs).toEqual([]);

    const history = loadSessionHistory(storage);
    expect(history).toHaveLength(1);
    expect(history[0].refillHistory).toEqual([]);
    expect(history[0].warpSegments).toEqual([]);
  });
});
