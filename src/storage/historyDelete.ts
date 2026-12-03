import {
  DIFFICULTY_LABELS,
  type GeneratedSession,
} from '../domain/types.ts';
import {
  clearSessionHistory,
  deleteSessionFromHistory,
  formatDateTimeJa,
  type StorageLike,
} from './localStore.ts';

export type HistoryDeleteTarget =
  | null
  | { readonly kind: 'single'; readonly sessionId: string }
  | { readonly kind: 'all' };

export interface HistoryDeletePreview {
  readonly id: string;
  readonly dateLabel: string;
  readonly scoreLabel: string;
  readonly summaryLabel: string;
  readonly memoExcerpt?: string;
}

export interface HistoryDeleteConfirmContent {
  readonly kind: 'single' | 'all';
  readonly title: string;
  readonly lead: string;
  readonly warning?: string;
  readonly scopeNote: string;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
  readonly targetCount: number;
  readonly preview?: HistoryDeletePreview;
}

export interface HistoryDeleteState {
  readonly history: GeneratedSession[];
  readonly selectedResultId: string | null;
  readonly pendingDelete: HistoryDeleteTarget;
}

export interface ConfirmHistoryDeleteResult {
  readonly state: HistoryDeleteState;
  readonly deletedCount: number;
  readonly deletedKind: 'single' | 'all' | 'none';
}

const MAX_MEMO_EXCERPT_LENGTH = 60;

function formatMemoExcerpt(memo?: string): string | undefined {
  const normalized = (memo ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return undefined;
  if (normalized.length <= MAX_MEMO_EXCERPT_LENGTH) return normalized;
  return `${normalized.slice(0, MAX_MEMO_EXCERPT_LENGTH)}…`;
}

export function buildHistoryDeletePreview(
  session: GeneratedSession,
): HistoryDeletePreview {
  const dateLabel = formatDateTimeJa(session.completedAt ?? session.createdAt);
  const scoreLabel = `${session.totalScore}pt`;
  const hintSummary = session.handoffHint?.summary?.trim();
  const summaryLabel =
    hintSummary ||
    `難易度:${DIFFICULTY_LABELS[session.config.difficulty]} / 縛り${session.rules.length}件 / スコア:${scoreLabel}`;
  const memoExcerpt = formatMemoExcerpt(session.memo);

  return {
    id: session.id,
    dateLabel,
    scoreLabel,
    summaryLabel,
    ...(memoExcerpt ? { memoExcerpt } : {}),
  };
}

export function buildHistoryDeleteConfirmContent(
  target: Exclude<HistoryDeleteTarget, null>,
  history: readonly GeneratedSession[],
): HistoryDeleteConfirmContent | null {
  if (target.kind === 'single') {
    const session = history.find((item) => item.id === target.sessionId);
    if (!session) return null;
    return {
      kind: 'single',
      title: 'この散歩履歴を削除しますか？',
      lead: '選択した1件の散歩履歴を削除します。削除すると元に戻せません。',
      scopeNote:
        '※ 削除対象はこの散歩履歴のみです。登録済みスポット・オリジナル縛り・重複抑制履歴は保持されます。',
      confirmLabel: '削除する',
      cancelLabel: 'キャンセル',
      targetCount: 1,
      preview: buildHistoryDeletePreview(session),
    };
  }

  if (history.length === 0) return null;

  return {
    kind: 'all',
    title: '散歩履歴をすべて削除しますか？',
    lead: `保存されている散歩履歴（全${history.length}件）を一括で削除します。`,
    warning:
      'すべての散歩履歴が完全に消去され、元に戻すことはできません。残したい記録がある場合は、先に JSON エクスポートまたは散歩メモのコピーで保存してください。',
    scopeNote:
      '※ 削除対象は「散歩履歴」のみです。登録済みスポット・オリジナル縛り・重複抑制履歴・進行中の散歩は削除されません。',
    confirmLabel: 'すべて削除する',
    cancelLabel: 'キャンセル',
    targetCount: history.length,
  };
}

export function requestSingleHistoryDelete(
  current: HistoryDeleteState,
  sessionId: string,
): HistoryDeleteState {
  if (!current.history.some((item) => item.id === sessionId)) {
    return { ...current, pendingDelete: null };
  }
  return {
    ...current,
    pendingDelete: { kind: 'single', sessionId },
  };
}

export function requestClearAllHistory(
  current: HistoryDeleteState,
): HistoryDeleteState {
  if (current.history.length === 0) {
    return { ...current, pendingDelete: null };
  }
  return {
    ...current,
    pendingDelete: { kind: 'all' },
  };
}

export function cancelPendingHistoryDelete(
  current: HistoryDeleteState,
): HistoryDeleteState {
  return {
    ...current,
    pendingDelete: null,
  };
}

export function confirmPendingHistoryDelete(
  current: HistoryDeleteState,
  storage?: StorageLike,
): ConfirmHistoryDeleteResult {
  const target = current.pendingDelete;
  if (!target) {
    return {
      state: current,
      deletedCount: 0,
      deletedKind: 'none',
    };
  }

  if (target.kind === 'single') {
    const existed = current.history.some((item) => item.id === target.sessionId);
    const nextHistory = deleteSessionFromHistory(target.sessionId, storage);
    const nextSelectedId =
      current.selectedResultId === target.sessionId
        ? (nextHistory[0]?.id ?? null)
        : current.selectedResultId;
    return {
      state: {
        history: nextHistory,
        selectedResultId: nextSelectedId,
        pendingDelete: null,
      },
      deletedCount: existed ? 1 : 0,
      deletedKind: existed ? 'single' : 'none',
    };
  }

  const prevCount = current.history.length;
  const nextHistory = clearSessionHistory(storage);
  return {
    state: {
      history: nextHistory,
      selectedResultId: null,
      pendingDelete: null,
    },
    deletedCount: prevCount,
    deletedKind: prevCount > 0 ? 'all' : 'none',
  };
}
