import { describe, expect, it } from 'vitest';
import rulesJson from '../src/data/rules.json';
import { createGeneratedSession } from '../src/domain/generator.ts';
import type { GeneratedSession, RuleDefinition } from '../src/domain/types.ts';
import {
  buildHistoryDeleteConfirmContent,
  buildHistoryDeletePreview,
  cancelPendingHistoryDelete,
  confirmPendingHistoryDelete,
  requestClearAllHistory,
  requestSingleHistoryDelete,
  type HistoryDeleteState,
} from '../src/storage/historyDelete.ts';
import {
  appendCompletedSession,
  createMemoryStorage,
  loadFamiliarSpots,
  loadRecentRuleIds,
  loadSessionHistory,
  recordRecentRuleIds,
  upsertFamiliarSpot,
} from '../src/storage/localStore.ts';

const ALL_RULES = rulesJson as RuleDefinition[];

function makeCompletedSession(overrides: {
  id: string;
  totalScore: number;
  memo?: string;
  completedAt?: string;
  createdAt?: string;
  summary?: string;
}): GeneratedSession {
  const base = createGeneratedSession(ALL_RULES, {
    id: overrides.id,
    config: {
      ruleCount: 4,
      difficulty: 'standard',
      revealMode: 'open',
      walkMode: 'solo',
      excludedCategories: [],
    },
    nowIso: overrides.createdAt ?? '2026-12-01T01:00:00.000Z',
    rng: () => 0.3,
  });

  return {
    ...base,
    status: 'completed',
    completedAt: overrides.completedAt ?? '2026-12-01T02:15:00.000Z',
    totalScore: overrides.totalScore,
    memo: overrides.memo ?? '',
    handoffHint: {
      ...base.handoffHint,
      summary:
        overrides.summary ??
        `難易度:スタンダード / 縛り4件 / スコア:${overrides.totalScore}pt`,
    },
  };
}

describe('historyDelete preview & confirm content', () => {
  it('builds single-delete preview with score, summary, and truncated memo excerpt', () => {
    const longMemo =
      '商店街で焼き立てのクロワッサンとメロンパンを買って川沿いのベンチで休憩した。\n夕焼けがとても綺麗だったので、次は逆方向の橋まで歩いてみようと思う記録です。';
    const session = makeCompletedSession({
      id: 'sq-mx5wdzpy-186',
      totalScore: 55,
      memo: longMemo,
      completedAt: '2026-12-03T08:30:00.000Z',
      summary: '難易度:スタンダード / 縛り4件 / スコア:55pt',
    });

    const preview = buildHistoryDeletePreview(session);
    expect(preview.id).toBe('sq-mx5wdzpy-186');
    expect(preview.scoreLabel).toBe('55pt');
    expect(preview.summaryLabel).toBe('難易度:スタンダード / 縛り4件 / スコア:55pt');
    expect(preview.dateLabel).toMatch(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/);
    expect(preview.memoExcerpt).toBeDefined();
    expect(preview.memoExcerpt?.endsWith('…')).toBe(true);
    expect(preview.memoExcerpt?.includes('\n')).toBe(false);

    const content = buildHistoryDeleteConfirmContent(
      { kind: 'single', sessionId: session.id },
      [session],
    );
    expect(content).not.toBeNull();
    expect(content?.kind).toBe('single');
    expect(content?.confirmLabel).toBe('削除する');
    expect(content?.cancelLabel).toBe('キャンセル');
    expect(content?.preview?.scoreLabel).toBe('55pt');
    expect(content?.scopeNote).toContain('散歩履歴のみ');
  });

  it('omits memoExcerpt when memo is blank and still shows handoffHint.summary', () => {
    const session = makeCompletedSession({
      id: 'sq-no-memo',
      totalScore: 210,
      memo: '   ',
      summary: '難易度:ハード / 縛り4件 / スコア:210pt',
    });

    const preview = buildHistoryDeletePreview(session);
    expect(preview.memoExcerpt).toBeUndefined();
    expect(preview.summaryLabel).toBe('難易度:ハード / 縛り4件 / スコア:210pt');
    expect(preview.scoreLabel).toBe('210pt');
  });

  it('builds bulk-delete confirm content with stronger warning and total count', () => {
    const s1 = makeCompletedSession({ id: 'sq-1', totalScore: 55 });
    const s2 = makeCompletedSession({ id: 'sq-2', totalScore: 210 });

    const content = buildHistoryDeleteConfirmContent({ kind: 'all' }, [s1, s2]);
    expect(content).not.toBeNull();
    expect(content?.kind).toBe('all');
    expect(content?.targetCount).toBe(2);
    expect(content?.confirmLabel).toBe('すべて削除する');
    expect(content?.cancelLabel).toBe('キャンセル');
    expect(content?.warning).toContain('元に戻すことはできません');
    expect(content?.lead).toContain('全2件');
    expect(content?.scopeNote).toContain('散歩履歴');
  });
});

describe('historyDelete confirm state transitions & localStorage persistence', () => {
  it('keeps localStorage untouched when single deletion is cancelled, and deletes only target on confirm', () => {
    const storage = createMemoryStorage();
    const s1 = makeCompletedSession({ id: 'sq-keep', totalScore: 210 });
    const s2 = makeCompletedSession({ id: 'sq-remove', totalScore: 55 });

    appendCompletedSession(s1, storage);
    appendCompletedSession(s2, storage);

    const initial: HistoryDeleteState = {
      history: loadSessionHistory(storage),
      selectedResultId: s2.id,
      pendingDelete: null,
    };
    expect(initial.history.map((h) => h.id)).toEqual(['sq-remove', 'sq-keep']);

    // 1. Request single delete -> Cancel
    const requested = requestSingleHistoryDelete(initial, s2.id);
    expect(requested.pendingDelete).toEqual({
      kind: 'single',
      sessionId: 'sq-remove',
    });
    expect(loadSessionHistory(storage).map((h) => h.id)).toEqual([
      'sq-remove',
      'sq-keep',
    ]);

    const cancelled = cancelPendingHistoryDelete(requested);
    expect(cancelled.pendingDelete).toBeNull();
    expect(cancelled.selectedResultId).toBe('sq-remove');
    expect(loadSessionHistory(storage).map((h) => h.id)).toEqual([
      'sq-remove',
      'sq-keep',
    ]);

    // 2. Request single delete -> Confirm
    const requestedAgain = requestSingleHistoryDelete(cancelled, s2.id);
    const confirmed = confirmPendingHistoryDelete(requestedAgain, storage);

    expect(confirmed.deletedKind).toBe('single');
    expect(confirmed.deletedCount).toBe(1);
    expect(confirmed.state.pendingDelete).toBeNull();
    expect(confirmed.state.history.map((h) => h.id)).toEqual(['sq-keep']);
    expect(confirmed.state.selectedResultId).toBe('sq-keep');
    expect(loadSessionHistory(storage).map((h) => h.id)).toEqual(['sq-keep']);
  });

  it('preserves selectedResultId when deleting a non-selected history item', () => {
    const storage = createMemoryStorage();
    const s1 = makeCompletedSession({ id: 'sq-selected', totalScore: 180 });
    const s2 = makeCompletedSession({ id: 'sq-other', totalScore: 90 });

    appendCompletedSession(s1, storage);
    appendCompletedSession(s2, storage);

    const initial: HistoryDeleteState = {
      history: loadSessionHistory(storage),
      selectedResultId: s1.id,
      pendingDelete: null,
    };

    const requested = requestSingleHistoryDelete(initial, s2.id);
    const confirmed = confirmPendingHistoryDelete(requested, storage);

    expect(confirmed.state.selectedResultId).toBe('sq-selected');
    expect(loadSessionHistory(storage).map((h) => h.id)).toEqual(['sq-selected']);
  });

  it('keeps localStorage untouched when clear-all is cancelled, and clears only history on confirm', () => {
    const storage = createMemoryStorage();
    const s1 = makeCompletedSession({ id: 'sq-a', totalScore: 55 });
    const s2 = makeCompletedSession({ id: 'sq-b', totalScore: 210 });

    appendCompletedSession(s1, storage);
    appendCompletedSession(s2, storage);
    recordRecentRuleIds(['route-no-main-road', 'waypoint-bakery-stop'], storage);
    upsertFamiliarSpot(
      {
        id: 'spot-station',
        name: '自宅最寄り駅',
        lat: 35.658,
        lng: 139.701,
        radiusMeters: 300,
      },
      storage,
    );

    const initial: HistoryDeleteState = {
      history: loadSessionHistory(storage),
      selectedResultId: s2.id,
      pendingDelete: null,
    };

    // 1. Request clear-all -> Cancel
    const requested = requestClearAllHistory(initial);
    expect(requested.pendingDelete).toEqual({ kind: 'all' });
    expect(loadSessionHistory(storage)).toHaveLength(2);

    const cancelled = cancelPendingHistoryDelete(requested);
    expect(cancelled.pendingDelete).toBeNull();
    expect(loadSessionHistory(storage)).toHaveLength(2);

    // 2. Request clear-all -> Confirm
    const requestedAgain = requestClearAllHistory(cancelled);
    const confirmed = confirmPendingHistoryDelete(requestedAgain, storage);

    expect(confirmed.deletedKind).toBe('all');
    expect(confirmed.deletedCount).toBe(2);
    expect(confirmed.state.pendingDelete).toBeNull();
    expect(confirmed.state.history).toEqual([]);
    expect(confirmed.state.selectedResultId).toBeNull();
    expect(loadSessionHistory(storage)).toEqual([]);

    // Duplicate suppression history and familiar spots must NOT be cleared
    expect(loadRecentRuleIds(storage)).toEqual([
      'route-no-main-road',
      'waypoint-bakery-stop',
    ]);
    expect(loadFamiliarSpots(storage).map((s) => s.id)).toEqual(['spot-station']);
  });

  it('handles no-op and missing target edge cases safely', () => {
    const storage = createMemoryStorage();
    const emptyState: HistoryDeleteState = {
      history: [],
      selectedResultId: null,
      pendingDelete: null,
    };

    expect(requestClearAllHistory(emptyState).pendingDelete).toBeNull();
    expect(
      requestSingleHistoryDelete(emptyState, 'missing-id').pendingDelete,
    ).toBeNull();

    const confirmed = confirmPendingHistoryDelete(emptyState, storage);
    expect(confirmed.deletedKind).toBe('none');
    expect(confirmed.deletedCount).toBe(0);
    expect(confirmed.state).toEqual(emptyState);
  });
});
