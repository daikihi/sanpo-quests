import {
  DIFFICULTY_LABELS,
  REVEAL_MODE_LABELS,
  RULE_CATEGORY_LABELS,
  WALK_MODE_LABELS,
  type FamiliarSpot,
  type GeneratedSession,
  type QuestEventKind,
  type QuestEventLog,
  type RuleEventPayload,
} from '../domain/types.ts';
import {
  formatRuleScoreSummary,
  summarizeScoreBreakdown,
} from '../domain/scorer.ts';
import { formatDistance } from '../domain/track.ts';
import { createSanpoMapView, type SanpoMapController } from '../map/mapView.ts';
import {
  exportSessionJson,
  formatWalkMemoText,
} from '../storage/localStore.ts';
import { copyToClipboard, downloadTextFile, el, showToast } from './dom.ts';

export interface ResultViewProps {
  selectedSession: GeneratedSession | null;
  history: GeneratedSession[];
  familiarSpots?: FamiliarSpot[];
  showDirectionIcons?: boolean;
  onSelectSession: (sessionId: string) => void;
  onDeleteHistory: (sessionId: string) => void;
  onClearAllHistory: () => void;
  onRetroactiveRuleEvent: (
    sessionId: string,
    ruleId: string,
    event: RuleEventPayload,
  ) => void;
  onStartNewWalk: () => void;
}

export interface MountedResultView {
  element: HTMLElement;
  cleanup: () => void;
}

const EVENT_KIND_META: Record<
  QuestEventKind,
  { label: string; icon: string; badgeClass: string }
> = {
  bonus: { label: '達成', icon: '＋', badgeClass: 'badge--bonus' },
  penalty: { label: '減点', icon: '−', badgeClass: 'badge--penalty' },
  counter: { label: 'カウント', icon: '#', badgeClass: 'badge--category' },
  location_check: {
    label: '現在地判定',
    icon: '◎',
    badgeClass: 'badge--category',
  },
  session_complete: { label: '完走判定', icon: '🏁', badgeClass: 'badge--neutral' },
  refill_add: { label: 'おかわり追加', icon: '＋', badgeClass: 'badge--secret' },
  refill_swap: { label: 'おかわり入替', icon: '↻', badgeClass: 'badge--secret' },
  memo: { label: 'メモ', icon: '📝', badgeClass: 'badge--hint' },
  warp: { label: '電車移動', icon: '🚃', badgeClass: 'badge--neutral' },
};

function formatDateShort(iso?: string): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatTimeOnly(iso?: string): string {
  if (!iso) return '--:--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--:--';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDurationMinutes(startedAt?: string, completedAt?: string): string | null {
  if (!startedAt || !completedAt) return null;
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(completedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return null;
  }
  const mins = Math.round((endMs - startMs) / 60_000);
  if (mins < 60) return `${mins}分`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h}時間${m}分`;
}

/**
 * Returns chronological review events for a session.
 * Uses `session.eventLogs` if present, and gracefully falls back to synthesizing events
 * from `progress[].history` for legacy v0.1 sessions.
 */
export function buildReviewTimeline(
  session: GeneratedSession,
): QuestEventLog[] {
  if (session.eventLogs && session.eventLogs.length > 0) {
    return [...session.eventLogs].sort((a, b) =>
      a.timestamp.localeCompare(b.timestamp),
    );
  }

  const allRules = [...session.rules, ...(session.retiredRules ?? [])];
  const synthesized: QuestEventLog[] = [];

  for (const rule of allRules) {
    const prog = session.progress[rule.ruleId];
    if (!prog) continue;
    prog.history.forEach((entry, idx) => {
      const kind: QuestEventKind =
        entry.bonusApplied > 0
          ? 'bonus'
          : entry.penaltyApplied > 0
            ? 'penalty'
            : entry.type === 'INCREMENT_COUNTER'
              ? 'counter'
              : entry.type === 'LOCATION_CHECK'
                ? 'location_check'
                : 'session_complete';
      synthesized.push({
        id: `legacy-${rule.ruleId}-${idx}`,
        kind,
        timestamp: entry.timestamp,
        ruleId: rule.ruleId,
        ruleTitle: rule.title,
        scoreDelta: entry.scoreDelta,
        detail: entry.detail ?? rule.title,
        point: entry.point,
      });
    });
  }

  return synthesized.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

export function mountResultView(props: ResultViewProps): MountedResultView {
  const { selectedSession, history, familiarSpots = [], showDirectionIcons = false } = props;
  const stack = el('div', { class: 'view-stack' });
  let reviewMapController: SanpoMapController | null = null;

  if (!selectedSession) {
    const newBtn = el(
      'button',
      { type: 'button', class: 'btn btn--primary btn--lg' },
      ['新しい散歩を抽選する'],
    );
    newBtn.addEventListener('click', props.onStartNewWalk);

    stack.append(
      el('div', { class: 'empty-card' }, [
        el('h2', {}, ['まだ完了した散歩記録がありません']),
        el('p', {}, [
          '散歩を終了すると、ここに最終スコア・振り返りマップ・タイムライン・連携 JSON 出力が表示されます。',
        ]),
        newBtn,
      ]),
    );
    return { element: stack, cleanup: () => {} };
  }

  const breakdown = summarizeScoreBreakdown(
    selectedSession.baseScore,
    selectedSession.rules,
    selectedSession.progress,
    {
      retiredRules: selectedSession.retiredRules,
      refillPenaltyTotal: selectedSession.refillPenaltyTotal,
    },
  );

  const wasBlind = selectedSession.config.revealMode !== 'open';
  const durationLabel = formatDurationMinutes(
    selectedSession.startedAt,
    selectedSession.completedAt,
  );
  const distanceMeters = selectedSession.totalDistanceMeters ?? 0;
  const warpCount = selectedSession.warpSegments?.length ?? 0;

  // --- Score Summary Card ---
  const scoreCard = el('section', { class: 'card score-hero' }, [
    wasBlind
      ? el('div', { class: 'reveal-callout' }, [
          `🔓 ${REVEAL_MODE_LABELS[selectedSession.config.revealMode]}を開示しました！下のルールを確認して自己採点を微調整できます。`,
        ])
      : null,
    el('div', { class: 'score-hero__meta' }, [
      el('span', { class: 'badge badge--neutral' }, [
        formatDateShort(
          selectedSession.completedAt ?? selectedSession.createdAt,
        ),
      ]),
      el('span', { class: 'badge badge--category' }, [
        `${DIFFICULTY_LABELS[selectedSession.config.difficulty]} / ${WALK_MODE_LABELS[selectedSession.config.walkMode]}`,
      ]),
      durationLabel
        ? el('span', { class: 'badge badge--neutral' }, [`所要 ${durationLabel}`])
        : null,
      distanceMeters > 0
        ? el('span', { class: 'badge badge--category' }, [
            `徒歩 ${formatDistance(distanceMeters)}` +
              (warpCount > 0 ? ` · 電車区切り${warpCount}回` : ''),
          ])
        : null,
    ]),
    el('div', { class: 'score-hero__main' }, [
      el('span', { class: 'metric-label' }, ['最終スコア']),
      el('strong', { class: 'score-hero__value' }, [
        `${breakdown.totalScore}pt`,
      ]),
    ]),
    el('div', { class: 'score-breakdown' }, [
      el('div', { class: 'score-breakdown__item' }, [
        el('span', {}, ['基礎点']),
        el('strong', {}, [`${breakdown.baseScore}pt`]),
      ]),
      el('div', { class: 'score-breakdown__item score-breakdown__item--bonus' }, [
        el('span', {}, ['加点合計']),
        el('strong', {}, [`+${breakdown.totalBonus}pt`]),
      ]),
      el('div', { class: 'score-breakdown__item score-breakdown__item--penalty' }, [
        el('span', {}, ['減点合計']),
        el('strong', {}, [`${breakdown.totalPenalty}pt`]),
      ]),
    ]),
    breakdown.refillPenaltyTotal < 0
      ? el('p', { class: 'helper-text' }, [
          `うち おかわりコスト合計: ${breakdown.refillPenaltyTotal}pt（おかわり ${selectedSession.refillHistory.length} 回）`,
        ])
      : null,
  ]);

  stack.append(scoreCard);

  // --- Walk Review Map & Synchronized Timeline ---
  const timelineEvents = buildReviewTimeline(selectedSession);
  const geoEvents = timelineEvents.filter((ev) => Boolean(ev.point));
  const hasMapData =
    (selectedSession.track?.length ?? 0) > 0 || geoEvents.length > 0;

  if (hasMapData || timelineEvents.length > 0) {
    let selectedEventId: string | null = geoEvents[0]?.id ?? null;
    const timelineRowMap = new Map<string, HTMLButtonElement>();

    function syncSelectedTimelineItem(
      eventId: string | null,
      shouldScroll: boolean,
    ): void {
      selectedEventId = eventId;
      for (const [id, btn] of timelineRowMap.entries()) {
        const active = id === selectedEventId;
        btn.classList.toggle('timeline-item--active', active);
        if (active) {
          btn.setAttribute('aria-current', 'true');
          if (shouldScroll) {
            btn.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }
        } else {
          btn.removeAttribute('aria-current');
        }
      }
    }

    const reviewCardChildren: Array<Node | null> = [
      el('div', { class: 'card__header' }, [
        el('h2', { class: 'card__title' }, ['振り返りマップ & タイムライン']),
        el('span', { class: 'badge badge--neutral' }, [
          `記録 ${timelineEvents.length}件 / ピン ${geoEvents.length}件`,
        ]),
      ]),
    ];

    if (hasMapData) {
      const reviewMapStatus = el('p', { class: 'helper-text map-status' }, [
        '振り返りマップ読み込み中（ピンをタップすると下のタイムラインと連動します）',
      ]);
      const reviewMapCanvas = el('div', {
        class: 'map-canvas',
        role: 'region',
        tabindex: '0',
        'aria-label': '散歩振り返りマップ（移動経路と達成・減点・メモ地点ピン）',
      });

      const fitBtn = el(
        'button',
        { type: 'button', class: 'btn btn--ghost btn--sm' },
        ['全体を表示'],
      );
      fitBtn.addEventListener('click', () => reviewMapController?.fitToData());

      reviewCardChildren.push(
        el('div', { class: 'map-toolbar' }, [
          el('div', { class: 'map-legend' }, [
            el('span', { class: 'legend-item' }, [
              el('span', { class: 'legend-dot legend-dot--bonus', 'aria-hidden': 'true' }),
              '達成 (+)',
            ]),
            el('span', { class: 'legend-item' }, [
              el('span', { class: 'legend-dot legend-dot--penalty', 'aria-hidden': 'true' }),
              '減点 (-)',
            ]),
            el('span', { class: 'legend-item' }, [
              el('span', { class: 'legend-dot legend-dot--memo', 'aria-hidden': 'true' }),
              'メモ',
            ]),
            el('span', { class: 'legend-item' }, [
              el('span', { class: 'legend-dot legend-dot--refill', 'aria-hidden': 'true' }),
              'おかわり',
            ]),
          ]),
          fitBtn,
        ]),
        reviewMapCanvas,
        reviewMapStatus,
      );

      window.requestAnimationFrame(() => {
        if (!reviewMapCanvas.isConnected) return;
        try {
          reviewMapController = createSanpoMapView({
            container: reviewMapCanvas,
            initialSpots: familiarSpots,
            initialTrack: selectedSession.track ?? [],
            initialWarpSegments: selectedSession.warpSegments ?? [],
            initialEventPins: geoEvents,
            showDirectionIcons,
            fitOnLoad: true,
            onStatusChange: (msg) => {
              reviewMapStatus.textContent = msg;
            },
            onEventPinClick: (eventId) => {
              syncSelectedTimelineItem(eventId, true);
            },
          });
        } catch {
          reviewMapStatus.textContent =
            'この環境では WebGL 地図を表示できませんでした（下のタイムラインは確認できます）';
        }
      });
    } else {
      reviewCardChildren.push(
        el('p', { class: 'helper-text' }, [
          'この散歩記録には GPS 座標が含まれていないため、時系列ログのみ表示しています。',
        ]),
      );
    }

    if (timelineEvents.length > 0) {
      const timelineList = el('div', {
        class: 'timeline-list',
        role: 'list',
        'aria-label': '散歩イベントのタイムライン',
      });

      for (const ev of timelineEvents) {
        const meta = EVENT_KIND_META[ev.kind];
        const hasPoint = Boolean(ev.point);
        const deltaStr =
          ev.scoreDelta > 0
            ? `+${ev.scoreDelta}pt`
            : ev.scoreDelta < 0
              ? `${ev.scoreDelta}pt`
              : '';

        const itemBtn = el(
          'button',
          {
            type: 'button',
            class: `timeline-item${ev.id === selectedEventId ? ' timeline-item--active' : ''}`,
            role: 'listitem',
          },
          [
            el('div', { class: 'timeline-item__top' }, [
              el('span', { class: 'timeline-item__time' }, [
                formatTimeOnly(ev.timestamp),
              ]),
              el('span', { class: `badge ${meta.badgeClass}` }, [
                `${meta.icon} ${meta.label}`,
              ]),
              deltaStr
                ? el(
                    'span',
                    {
                      class: `badge ${ev.scoreDelta > 0 ? 'badge--bonus' : 'badge--penalty'}`,
                    },
                    [deltaStr],
                  )
                : null,
              hasPoint
                ? el('span', { class: 'timeline-item__pin', title: '地図ピンあり' }, [
                    '📍',
                  ])
                : null,
            ]),
            ev.ruleTitle
              ? el('strong', { class: 'timeline-item__title' }, [ev.ruleTitle])
              : null,
            el('p', { class: 'timeline-item__detail' }, [ev.detail]),
          ],
        );

        itemBtn.addEventListener('click', () => {
          syncSelectedTimelineItem(ev.id, false);
          if (hasPoint) {
            reviewMapController?.focusEventPin(ev.id);
          } else {
            showToast('このイベントには位置座標が紐づいていません', 'info');
          }
        });

        timelineRowMap.set(ev.id, itemBtn);
        timelineList.append(itemBtn);
      }

      reviewCardChildren.push(timelineList);
    }

    stack.append(el('section', { class: 'card' }, reviewCardChildren));
  }

  // --- Disclosed rules + multi-hit score summary + retroactive self-scoring ---
  const rulesSection = el('section', { class: 'stack' }, [
    el('div', { class: 'section-header' }, [
      el('h2', { class: 'section-title' }, ['開示ルール & 振り返り採点']),
    ]),
  ]);

  for (const rule of selectedSession.rules) {
    const state = selectedSession.progress[rule.ruleId];
    const delta = state?.scoreDelta ?? 0;
    const summaryText = formatRuleScoreSummary(rule, state);
    const isMultiHit =
      (state?.bonusCount ?? 0) > 1 ||
      (state?.penaltyCount ?? 0) > 1 ||
      ((state?.bonusCount ?? 0) > 0 && (state?.penaltyCount ?? 0) > 0);

    const adjustBar = el('div', { class: 'eval-actions' });
    if (
      rule.evaluator.kind === 'manual' ||
      (rule.evaluator.kind === 'session_rule' &&
        rule.evaluator.maxDurationMinutes === undefined &&
        rule.unitPenalty < 0)
    ) {
      if (rule.unitBonus > 0) {
        const bBtn = el(
          'button',
          { type: 'button', class: 'btn btn--bonus btn--sm' },
          [`＋達成 (+${rule.unitBonus}pt)`],
        );
        bBtn.addEventListener('click', () =>
          props.onRetroactiveRuleEvent(selectedSession.id, rule.ruleId, {
            type: 'MARK_BONUS',
            timestamp: new Date().toISOString(),
          }),
        );
        adjustBar.append(bBtn);
      }
      if (rule.unitPenalty < 0) {
        const pBtn = el(
          'button',
          { type: 'button', class: 'btn btn--penalty btn--sm' },
          [`−違反 (${rule.unitPenalty}pt)`],
        );
        pBtn.addEventListener('click', () =>
          props.onRetroactiveRuleEvent(selectedSession.id, rule.ruleId, {
            type: 'MARK_PENALTY',
            timestamp: new Date().toISOString(),
          }),
        );
        adjustBar.append(pBtn);
      }
    } else if (rule.evaluator.kind === 'counter') {
      const cBtn = el(
        'button',
        { type: 'button', class: 'btn btn--secondary btn--sm' },
        [`+1 ${rule.evaluator.unitLabel}記録`],
      );
      cBtn.addEventListener('click', () =>
        props.onRetroactiveRuleEvent(selectedSession.id, rule.ruleId, {
          type: 'INCREMENT_COUNTER',
          timestamp: new Date().toISOString(),
        }),
      );
      adjustBar.append(cBtn);
    }

    if ((state?.history.length ?? 0) > 0) {
      const undoBtn = el(
        'button',
        { type: 'button', class: 'btn btn--ghost btn--sm' },
        ['Undo'],
      );
      undoBtn.addEventListener('click', () =>
        props.onRetroactiveRuleEvent(selectedSession.id, rule.ruleId, {
          type: 'UNDO_LAST',
        }),
      );
      adjustBar.append(undoBtn);
    }

    rulesSection.append(
      el('article', { class: 'card rule-card' }, [
        el('div', { class: 'rule-card__badges' }, [
          el('span', { class: 'badge badge--category' }, [
            RULE_CATEGORY_LABELS[rule.category],
          ]),
          el(
            'span',
            {
              class: `badge ${delta > 0 ? 'badge--bonus' : delta < 0 ? 'badge--penalty' : 'badge--neutral'}`,
            },
            [summaryText],
          ),
        ]),
        el('h3', { class: 'rule-card__title' }, [rule.title]),
        el('p', { class: 'rule-card__desc' }, [rule.description]),
        isMultiHit
          ? el('p', { class: 'multi-hit-summary' }, [
              `内訳: ${summaryText}`,
            ])
          : null,
        state?.lastCheckDetail
          ? el('p', { class: 'check-detail' }, [state.lastCheckDetail])
          : null,
        adjustBar.childElementCount > 0 ? adjustBar : null,
      ]),
    );
  }

  // Show swapped-out (retired) rules with preserved logs
  if ((selectedSession.retiredRules?.length ?? 0) > 0) {
    rulesSection.append(
      el('div', { class: 'section-header' }, [
        el('h3', { class: 'section-subtitle' }, [
          `入れ替え済みルール（${selectedSession.retiredRules.length}件・ログ保持）`,
        ]),
      ]),
    );

    for (const retired of selectedSession.retiredRules) {
      const state = selectedSession.progress[retired.ruleId];
      const delta = state?.scoreDelta ?? 0;
      const summaryText = formatRuleScoreSummary(retired, state);

      rulesSection.append(
        el('article', { class: 'card rule-card rule-card--retired' }, [
          el('div', { class: 'rule-card__badges' }, [
            el('span', { class: 'badge badge--neutral' }, ['入れ替え済み']),
            el(
              'span',
              {
                class: `badge ${delta > 0 ? 'badge--bonus' : delta < 0 ? 'badge--penalty' : 'badge--neutral'}`,
              },
              [summaryText],
            ),
          ]),
          el('h3', { class: 'rule-card__title' }, [retired.title]),
          state?.lastCheckDetail
            ? el('p', { class: 'check-detail' }, [state.lastCheckDetail])
            : null,
        ]),
      );
    }
  }

  stack.append(rulesSection);

  // --- Export & Handoff ---
  const memoText = formatWalkMemoText(selectedSession);
  const jsonText = exportSessionJson(selectedSession);

  const copyMemoBtn = el(
    'button',
    { type: 'button', class: 'btn btn--primary' },
    ['散歩メモをコピー'],
  );
  copyMemoBtn.addEventListener('click', async () => {
    const ok = await copyToClipboard(memoText);
    showToast(
      ok ? '散歩メモをクリップボードにコピーしました' : 'コピーに失敗しました',
      ok ? 'success' : 'error',
    );
  });

  const copyJsonBtn = el(
    'button',
    { type: 'button', class: 'btn btn--secondary' },
    ['連携JSONをコピー'],
  );
  copyJsonBtn.addEventListener('click', async () => {
    const ok = await copyToClipboard(jsonText);
    showToast(
      ok ? '連携用 JSON をコピーしました' : 'コピーに失敗しました',
      ok ? 'success' : 'error',
    );
  });

  const downloadJsonBtn = el(
    'button',
    { type: 'button', class: 'btn btn--secondary' },
    ['.json を保存'],
  );
  downloadJsonBtn.addEventListener('click', () => {
    const stamp = (selectedSession.completedAt ?? selectedSession.createdAt)
      .slice(0, 16)
      .replace(/[-:T]/g, '');
    downloadTextFile(`sanpo-quests-${stamp}.json`, jsonText);
    showToast('JSON ファイルをダウンロードしました', 'success');
  });

  const exportCard = el('section', { class: 'card' }, [
    el('h2', { class: 'card__title' }, ['メモ出力 & 連携 JSON']),
    el('div', { class: 'export-actions' }, [
      copyMemoBtn,
      copyJsonBtn,
      downloadJsonBtn,
    ]),
    el('details', { class: 'preview-details' }, [
      el('summary', {}, ['散歩メモのプレビューを表示']),
      el('pre', { class: 'code-preview' }, [memoText]),
    ]),
  ]);
  stack.append(exportCard);

  // --- History List ---
  if (history.length > 0) {
    const list = el('div', { class: 'history-list' });
    for (const item of history) {
      const isActive = item.id === selectedSession.id;
      const distBadge =
        (item.totalDistanceMeters ?? 0) > 0
          ? ` / ${formatDistance(item.totalDistanceMeters)}`
          : '';
      const dateLabel = formatDateShort(item.completedAt ?? item.createdAt);
      const selectBtn = el(
        'button',
        {
          type: 'button',
          class: `history-row${isActive ? ' history-row--active' : ''}`,
        },
        [
          el('div', { class: 'history-row__info' }, [
            el('strong', {}, [`${dateLabel} · ${item.totalScore}pt`]),
            el('span', { class: 'history-row__meta' }, [
              `${DIFFICULTY_LABELS[item.config.difficulty]} / ${REVEAL_MODE_LABELS[item.config.revealMode]} / 縛り${item.rules.length}件${distBadge}`,
            ]),
          ]),
        ],
      );
      selectBtn.addEventListener('click', () => props.onSelectSession(item.id));

      const deleteBtn = el(
        'button',
        {
          type: 'button',
          class: 'btn btn--ghost-danger btn--sm',
          'aria-label': `${dateLabel}（${item.totalScore}pt）の散歩履歴を削除`,
        },
        ['削除'],
      );
      deleteBtn.addEventListener('click', () => {
        props.onDeleteHistory(item.id);
      });

      list.append(el('div', { class: 'history-item' }, [selectBtn, deleteBtn]));
    }

    const clearAllBtn = el(
      'button',
      {
        type: 'button',
        class: 'btn btn--ghost-danger btn--sm',
        'aria-label': `散歩履歴をすべて消去（全${history.length}件）`,
      },
      ['散歩履歴をすべて消去'],
    );
    clearAllBtn.addEventListener('click', () => {
      props.onClearAllHistory();
    });

    stack.append(
      el('section', { class: 'card' }, [
        el('div', { class: 'card__header' }, [
          el('h2', { class: 'card__title' }, [`過去の散歩履歴 (${history.length})`]),
          (() => {
            const btn = el(
              'button',
              { type: 'button', class: 'btn btn--ghost btn--sm' },
              ['新しい散歩へ'],
            );
            btn.addEventListener('click', props.onStartNewWalk);
            return btn;
          })(),
        ]),
        list,
        el('div', { class: 'history-card__footer' }, [
          el('span', { class: 'helper-text' }, [
            '削除時は確認ダイアログが表示されます',
          ]),
          clearAllBtn,
        ]),
      ]),
    );
  }

  return {
    element: stack,
    cleanup: () => {
      reviewMapController?.destroy();
      reviewMapController = null;
    },
  };
}
