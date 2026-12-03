import './style.css';
import rulesJson from './data/rules.json';
import {
  buildHandoffHint,
  createGeneratedSession,
  createInitialProgress,
  rerollSingleRule,
  resolveRule,
} from './domain/generator.ts';
import {
  evaluateSessionCompletion,
} from './domain/evaluator.ts';
import { applyRefillAdd, applyRefillSwap } from './domain/refill.ts';
import {
  appendTrackPointToSession,
  getLatestTrackPoint,
  recordMemoEventInSession,
  recordRuleEventInSession,
  splitTrackAtPoint,
  startTransitWarpSegment,
  type WarpSuggestion,
} from './domain/track.ts';
import type {
  FamiliarSpot,
  GeneratedSession,
  GeoPoint,
  RuleDefinition,
  RuleEventPayload,
  SessionConfig,
} from './domain/types.ts';
import {
  buildHistoryDeleteConfirmContent,
  cancelPendingHistoryDelete,
  confirmPendingHistoryDelete,
  requestClearAllHistory,
  requestSingleHistoryDelete,
  type HistoryDeleteTarget,
} from './storage/historyDelete.ts';
import {
  appendCompletedSession,
  clearActiveSession,
  deleteCustomRule,
  deleteFamiliarSpot,
  loadActiveSession,
  loadCustomRules,
  loadFamiliarSpots,
  loadLastConfig,
  loadRecentRuleIds,
  loadSessionHistory,
  recordRecentRuleIds,
  saveActiveSession,
  saveLastConfig,
  upsertCustomRule,
  upsertFamiliarSpot,
} from './storage/localStore.ts';
import type { UserLocationPoint } from './map/mapView.ts';
import { el, showToast } from './ui/dom.ts';
import { renderDrawView } from './ui/drawView.ts';
import { mountMapTabView, type MountedMapTabView } from './ui/mapTabView.ts';
import {
  openHistoryDeleteConfirmModal,
  openImportModal,
  openRuleCatalogModal,
  openSpotsModal,
} from './ui/modals.ts';
import { mountPlayView, type MountedPlayView } from './ui/playView.ts';
import { mountResultView, type MountedResultView } from './ui/resultView.ts';

const DEFAULT_RULES = rulesJson as RuleDefinition[];

type ActiveTab = 'draw' | 'play' | 'map' | 'result';

interface AppState {
  activeTab: ActiveTab;
  config: SessionConfig;
  draftSession: GeneratedSession | null;
  activeSession: GeneratedSession | null;
  history: GeneratedSession[];
  selectedResultId: string | null;
  pendingHistoryDelete: HistoryDeleteTarget;
  familiarSpots: FamiliarSpot[];
  customRules: RuleDefinition[];
  showDirectionIcons: boolean;
  autoSampleTrack: boolean;
  lastKnownLocation: UserLocationPoint | null;
  pendingWarpSuggestion: WarpSuggestion | null;
}

const DEFAULT_CONFIG: SessionConfig = {
  ruleCount: 2,
  difficulty: 'standard',
  revealMode: 'open',
  walkMode: 'solo',
  excludedCategories: [],
};

const savedActive = loadActiveSession();
const savedHistory = loadSessionHistory();

const state: AppState = {
  activeTab: savedActive ? 'play' : 'draw',
  config: loadLastConfig() ?? DEFAULT_CONFIG,
  draftSession: null,
  activeSession: savedActive,
  history: savedHistory,
  selectedResultId: savedHistory[0]?.id ?? null,
  pendingHistoryDelete: null,
  familiarSpots: loadFamiliarSpots(),
  customRules: loadCustomRules(),
  showDirectionIcons: false, // Default OFF per specification
  autoSampleTrack: false,
  lastKnownLocation: null,
  pendingWarpSuggestion: null,
};

function getAllRules(): RuleDefinition[] {
  return [...state.customRules, ...DEFAULT_RULES];
}

let mountedPlayView: MountedPlayView | null = null;
let mountedMapTabView: MountedMapTabView | null = null;
let mountedResultView: MountedResultView | null = null;

function cleanupPlayView(): void {
  if (mountedPlayView) {
    mountedPlayView.cleanup();
    mountedPlayView = null;
  }
}

function cleanupMapTabView(): void {
  if (mountedMapTabView) {
    mountedMapTabView.cleanup();
    mountedMapTabView = null;
  }
}

function cleanupResultView(): void {
  if (mountedResultView) {
    mountedResultView.cleanup();
    mountedResultView = null;
  }
}

function cleanupActiveViews(): void {
  cleanupPlayView();
  cleanupMapTabView();
  cleanupResultView();
}

function handleConfigChange(nextConfig: SessionConfig): void {
  state.config = nextConfig;
  saveLastConfig(nextConfig);

  // Re-resolve pinned/existing draft rules to reflect difficulty or revealMode change
  if (state.draftSession) {
    const defMap = new Map(getAllRules().map((r) => [r.id, r]));
    const resolved = state.draftSession.rules.map((r) => {
      const def = defMap.get(r.ruleId);
      return def ? resolveRule(def, nextConfig.difficulty, r.pinned) : r;
    });
    const nextProgress = { ...state.draftSession.progress };
    for (const r of resolved) {
      if (!nextProgress[r.ruleId]) {
        nextProgress[r.ruleId] = createInitialProgress(r.ruleId);
      }
    }
    state.draftSession = {
      ...state.draftSession,
      config: { ...nextConfig, excludedCategories: [...nextConfig.excludedCategories] },
      rules: resolved,
      progress: nextProgress,
      handoffHint: buildHandoffHint(
        nextConfig,
        resolved,
        state.draftSession.totalScore,
      ),
    };
  }
  renderApp();
}

function handleDraw(): void {
  const pinnedRules = state.draftSession
    ? state.draftSession.rules.filter((r) => r.pinned)
    : [];
  const recentRuleIds = loadRecentRuleIds();

  const drawn = createGeneratedSession(getAllRules(), {
    config: state.config,
    pinnedRules,
    recentRuleIds,
  });

  if (drawn.rules.length === 0) {
    showToast(
      '条件に合うルールが見つかりませんでした。除外カテゴリを減らしてください。',
      'error',
    );
    return;
  }

  state.draftSession = drawn;
  recordRecentRuleIds(drawn.rules.map((r) => r.ruleId));
  showToast(`${drawn.rules.length}件の縛りを抽選しました`, 'success');
  renderApp();
}

function handleTogglePin(index: number): void {
  if (!state.draftSession) return;
  const rules = state.draftSession.rules.map((r, idx) =>
    idx === index ? { ...r, pinned: !r.pinned } : r,
  );
  state.draftSession = { ...state.draftSession, rules };
  renderApp();
}

function handleRerollOne(index: number): void {
  if (!state.draftSession) return;
  const recentRuleIds = loadRecentRuleIds();
  const nextRules = rerollSingleRule(
    getAllRules(),
    state.draftSession.rules,
    index,
    {
      config: state.config,
      recentRuleIds,
    },
  );
  const nextProgress = Object.fromEntries(
    nextRules.map((r) => [r.ruleId, createInitialProgress(r.ruleId)]),
  );

  state.draftSession = {
    ...state.draftSession,
    rules: nextRules,
    progress: nextProgress,
    handoffHint: buildHandoffHint(
      state.config,
      nextRules,
      state.draftSession.totalScore,
    ),
  };
  recordRecentRuleIds([nextRules[index].ruleId]);
  showToast('枠をリロールしました', 'info');
  renderApp();
}

function handleStartWalk(): void {
  if (!state.draftSession || state.draftSession.rules.length === 0) return;

  const started: GeneratedSession = {
    ...state.draftSession,
    status: 'active',
    startedAt: new Date().toISOString(),
  };
  state.activeSession = started;
  state.draftSession = null;
  saveActiveSession(started);

  cleanupPlayView();
  state.activeTab = 'play';
  showToast('散歩をスタートしました！安全に気をつけて楽しんでください', 'success');
  renderApp();
}

function refreshPlayViewOrRender(): void {
  if (
    state.activeTab === 'play' &&
    mountedPlayView &&
    state.activeSession &&
    mountedPlayView.sessionId === state.activeSession.id
  ) {
    mountedPlayView.update(
      state.activeSession,
      state.familiarSpots,
      state.pendingWarpSuggestion,
    );
  } else if (state.activeTab === 'map' && mountedMapTabView) {
    mountedMapTabView.update(
      state.activeSession,
      state.familiarSpots,
      state.pendingWarpSuggestion,
    );
  } else {
    renderApp();
  }
}

function handlePlayRuleEvent(ruleId: string, event: RuleEventPayload): void {
  if (!state.activeSession) return;
  const latestPoint = getLatestTrackPoint(state.activeSession);
  const enrichedEvent: RuleEventPayload =
    event.type !== 'UNDO_LAST' && !event.point && latestPoint
      ? { ...event, point: { lat: latestPoint.lat, lng: latestPoint.lng } }
      : event;

  const updated = recordRuleEventInSession(
    state.activeSession,
    ruleId,
    enrichedEvent,
  );
  state.activeSession = updated;
  saveActiveSession(updated);
  refreshPlayViewOrRender();
}

function handleRecordTrackPoint(
  point: GeoPoint,
  meta?: { accuracyMeters?: number; source?: 'manual' | 'auto' },
): void {
  state.lastKnownLocation = {
    lat: point.lat,
    lng: point.lng,
    accuracyMeters: meta?.accuracyMeters,
  };
  if (!state.activeSession) return;
  const result = appendTrackPointToSession(state.activeSession, point, {
    accuracyMeters: meta?.accuracyMeters,
    source: meta?.source ?? 'manual',
    force: meta?.source !== 'auto',
  });
  state.activeSession = result.session;
  if (result.warpSuggestion) {
    state.pendingWarpSuggestion = result.warpSuggestion;
  }
  saveActiveSession(state.activeSession);
  refreshPlayViewOrRender();
}

function handleStartTransitWarp(label?: string): void {
  if (!state.activeSession) return;
  state.activeSession = startTransitWarpSegment(state.activeSession, {
    label,
    source: 'user',
  });
  state.pendingWarpSuggestion = null;
  saveActiveSession(state.activeSession);
  showToast('電車移動区間を区切りました', 'info');
  refreshPlayViewOrRender();
}

function handleAcceptWarpSuggestion(label?: string): void {
  if (!state.activeSession || !state.pendingWarpSuggestion) return;
  state.activeSession = splitTrackAtPoint(
    state.activeSession,
    state.pendingWarpSuggestion.pointIndex,
    { label, source: 'prompted' },
  );
  state.pendingWarpSuggestion = null;
  saveActiveSession(state.activeSession);
  showToast('電車移動区間として区切りました（徒歩距離から除外）', 'success');
  refreshPlayViewOrRender();
}

function handleDismissWarpSuggestion(): void {
  state.pendingWarpSuggestion = null;
  refreshPlayViewOrRender();
}

function handleRefillAdd(): void {
  if (!state.activeSession) return;
  const latest = getLatestTrackPoint(state.activeSession);
  const result = applyRefillAdd(state.activeSession, getAllRules(), {
    recentRuleIds: loadRecentRuleIds(),
    point: latest ? { lat: latest.lat, lng: latest.lng } : undefined,
  });
  if (!result.ok) {
    showToast(result.error, 'error');
    return;
  }
  state.activeSession = result.session;
  recordRecentRuleIds([result.addedRule.ruleId]);
  saveActiveSession(state.activeSession);
  showToast(
    result.record.penaltyApplied < 0
      ? `おかわり追加しました（${result.record.penaltyApplied}pt）`
      : 'おかわり追加しました（無料）',
    'success',
  );
  refreshPlayViewOrRender();
}

function handleRefillSwap(targetRuleId: string): void {
  if (!state.activeSession) return;
  const latest = getLatestTrackPoint(state.activeSession);
  const result = applyRefillSwap(
    state.activeSession,
    getAllRules(),
    targetRuleId,
    {
      recentRuleIds: loadRecentRuleIds(),
      point: latest ? { lat: latest.lat, lng: latest.lng } : undefined,
    },
  );
  if (!result.ok) {
    showToast(result.error, 'error');
    return;
  }
  state.activeSession = result.session;
  recordRecentRuleIds([result.addedRule.ruleId]);
  saveActiveSession(state.activeSession);
  showToast(
    result.record.penaltyApplied < 0
      ? `クエストを入れ替えました（${result.record.penaltyApplied}pt）`
      : 'クエストを無料で入れ替えました',
    'success',
  );
  refreshPlayViewOrRender();
}

function handleAddMemoPin(note: string, point?: GeoPoint): void {
  if (!state.activeSession) return;
  state.activeSession = recordMemoEventInSession(state.activeSession, note, {
    point,
  });
  saveActiveSession(state.activeSession);
  refreshPlayViewOrRender();
}

function handleSecretLocationCheck(
  point: GeoPoint,
  accuracyMeters?: number,
): void {
  if (!state.activeSession) return;
  const tracked = appendTrackPointToSession(state.activeSession, point, {
    accuracyMeters,
    source: 'event',
  });
  let updated = tracked.session;
  if (tracked.warpSuggestion) {
    state.pendingWarpSuggestion = tracked.warpSuggestion;
  }
  for (const rule of updated.rules) {
    if (rule.evaluator.kind !== 'location_check') continue;
    updated = recordRuleEventInSession(updated, rule.ruleId, {
      type: 'LOCATION_CHECK',
      timestamp: new Date().toISOString(),
      point,
      familiarSpots: state.familiarSpots,
    });
  }
  state.activeSession = updated;
  saveActiveSession(updated);
  refreshPlayViewOrRender();
}

function handleMemoChange(memo: string): void {
  if (!state.activeSession) return;
  state.activeSession = { ...state.activeSession, memo };
  saveActiveSession(state.activeSession);
}

function handleFinishSession(): void {
  if (!state.activeSession) return;
  const completed = evaluateSessionCompletion(
    state.activeSession,
    new Date().toISOString(),
    true,
  );

  state.history = appendCompletedSession(completed);
  state.selectedResultId = completed.id;
  state.activeSession = null;
  state.pendingWarpSuggestion = null;
  clearActiveSession();

  cleanupPlayView();
  state.activeTab = 'result';
  showToast(`散歩終了！最終スコア: ${completed.totalScore}pt`, 'success');
  renderApp();
}

function handleRetroactiveRuleEvent(
  sessionId: string,
  ruleId: string,
  event: RuleEventPayload,
): void {
  const target = state.history.find((h) => h.id === sessionId);
  if (!target) return;
  const updated = recordRuleEventInSession(target, ruleId, event);
  state.history = appendCompletedSession(updated);
  state.selectedResultId = updated.id;
  renderApp();
}

function openPendingHistoryDeleteConfirm(): void {
  if (!state.pendingHistoryDelete) return;
  const content = buildHistoryDeleteConfirmContent(
    state.pendingHistoryDelete,
    state.history,
  );
  if (!content) {
    state.pendingHistoryDelete = null;
    return;
  }

  openHistoryDeleteConfirmModal({
    content,
    onConfirm: () => {
      const result = confirmPendingHistoryDelete({
        history: state.history,
        selectedResultId: state.selectedResultId,
        pendingDelete: state.pendingHistoryDelete,
      });
      state.history = result.state.history;
      state.selectedResultId = result.state.selectedResultId;
      state.pendingHistoryDelete = result.state.pendingDelete;

      if (result.deletedKind === 'single') {
        showToast('散歩履歴を1件削除しました', 'info');
      } else if (result.deletedKind === 'all') {
        showToast(
          `散歩履歴をすべて削除しました（${result.deletedCount}件）`,
          'info',
        );
      }
      renderApp();
    },
    onCancel: () => {
      const next = cancelPendingHistoryDelete({
        history: state.history,
        selectedResultId: state.selectedResultId,
        pendingDelete: state.pendingHistoryDelete,
      });
      state.pendingHistoryDelete = next.pendingDelete;
    },
  });
}

function handleRequestDeleteHistory(sessionId: string): void {
  const next = requestSingleHistoryDelete(
    {
      history: state.history,
      selectedResultId: state.selectedResultId,
      pendingDelete: state.pendingHistoryDelete,
    },
    sessionId,
  );
  state.pendingHistoryDelete = next.pendingDelete;
  openPendingHistoryDeleteConfirm();
}

function handleRequestClearAllHistory(): void {
  const next = requestClearAllHistory({
    history: state.history,
    selectedResultId: state.selectedResultId,
    pendingDelete: state.pendingHistoryDelete,
  });
  state.pendingHistoryDelete = next.pendingDelete;
  openPendingHistoryDeleteConfirm();
}

function handleOpenCatalog(): void {
  openRuleCatalogModal({
    getDefaultRules: () => DEFAULT_RULES,
    getCustomRules: () => state.customRules,
    currentDifficulty: state.config.difficulty,
    onAddCustomRule: (rule) => {
      state.customRules = upsertCustomRule(rule);
      renderApp();
    },
    onDeleteCustomRule: (ruleId) => {
      state.customRules = deleteCustomRule(ruleId);
      renderApp();
    },
  });
}

function handleOpenSpots(): void {
  openSpotsModal({
    getSpots: () => state.familiarSpots,
    onSaveSpot: (spot: FamiliarSpot) => {
      state.familiarSpots = upsertFamiliarSpot(spot);
      refreshPlayViewOrRender();
    },
    onDeleteSpot: (spotId: string) => {
      state.familiarSpots = deleteFamiliarSpot(spotId);
      refreshPlayViewOrRender();
    },
  });
}

function handleOpenImport(): void {
  openImportModal((imported) => {
    if (imported.status === 'completed') {
      state.history = appendCompletedSession(imported);
      state.selectedResultId = imported.id;
      cleanupPlayView();
      state.activeTab = 'result';
    } else if (imported.status === 'active') {
      state.activeSession = imported;
      saveActiveSession(imported);
      cleanupPlayView();
      state.activeTab = 'play';
    } else {
      state.config = imported.config;
      state.draftSession = imported;
      cleanupPlayView();
      state.activeTab = 'draw';
    }
    renderApp();
  });
}

function switchTab(tab: ActiveTab): void {
  if (state.activeTab === tab) return;
  cleanupActiveViews();
  state.activeTab = tab;
  renderApp();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function renderApp(): void {
  const root = document.querySelector<HTMLDivElement>('#app');
  if (!root) return;

  cleanupActiveViews();
  root.innerHTML = '';

  const header = el('header', { class: 'app-header' }, [
    el('div', { class: 'app-header__inner' }, [
      el('div', { class: 'brand' }, [
        el('h1', { class: 'brand__title' }, ['Sanpo Quests']),
        el('p', { class: 'brand__sub' }, ['週末ウォーク縛りルールジェネレータ']),
      ]),
      state.activeSession
        ? el('span', { class: 'live-pill' }, ['散歩中'])
        : null,
    ]),
  ]);

  const main = el('main', { class: 'app-main', id: 'main-content' });

  if (state.activeTab === 'draw') {
    main.append(
      renderDrawView({
        config: state.config,
        draftSession: state.draftSession,
        familiarSpotCount: state.familiarSpots.length,
        totalRuleCount: getAllRules().length,
        onConfigChange: handleConfigChange,
        onDraw: handleDraw,
        onTogglePin: handleTogglePin,
        onRerollOne: handleRerollOne,
        onStartWalk: handleStartWalk,
        onOpenCatalog: handleOpenCatalog,
        onOpenSpots: handleOpenSpots,
        onOpenImport: handleOpenImport,
      }),
    );
  } else if (state.activeTab === 'play') {
    mountedPlayView = mountPlayView({
      session: state.activeSession,
      familiarSpots: state.familiarSpots,
      autoSampleTrack: state.autoSampleTrack,
      pendingWarpSuggestion: state.pendingWarpSuggestion,
      onRuleEvent: handlePlayRuleEvent,
      onSecretLocationCheck: handleSecretLocationCheck,
      onRecordTrackPoint: handleRecordTrackPoint,
      onToggleAutoSampleTrack: (enabled) => {
        state.autoSampleTrack = enabled;
      },
      onStartTransitWarp: handleStartTransitWarp,
      onAcceptWarpSuggestion: handleAcceptWarpSuggestion,
      onDismissWarpSuggestion: handleDismissWarpSuggestion,
      onRefillAdd: handleRefillAdd,
      onRefillSwap: handleRefillSwap,
      onMemoChange: handleMemoChange,
      onAddMemoPin: handleAddMemoPin,
      onFinishSession: handleFinishSession,
      onGoToDraw: () => switchTab('draw'),
      onGoToMap: () => switchTab('map'),
      onOpenSpots: handleOpenSpots,
    });
    main.append(mountedPlayView.element);
  } else if (state.activeTab === 'map') {
    mountedMapTabView = mountMapTabView({
      session: state.activeSession,
      familiarSpots: state.familiarSpots,
      showDirectionIcons: state.showDirectionIcons,
      lastKnownLocation: state.lastKnownLocation,
      pendingWarpSuggestion: state.pendingWarpSuggestion,
      onLocationAcquired: (loc) => {
        state.lastKnownLocation = loc;
      },
      onRecordTrackPoint: handleRecordTrackPoint,
      onStartTransitWarp: handleStartTransitWarp,
      onAcceptWarpSuggestion: handleAcceptWarpSuggestion,
      onDismissWarpSuggestion: handleDismissWarpSuggestion,
      onToggleDirectionIcons: (visible) => {
        state.showDirectionIcons = visible;
      },
      onGoToDraw: () => switchTab('draw'),
    });
    main.append(mountedMapTabView.element);
  } else {
    const selectedSession =
      state.history.find((h) => h.id === state.selectedResultId) ??
      state.history[0] ??
      null;
    mountedResultView = mountResultView({
      selectedSession,
      history: state.history,
      familiarSpots: state.familiarSpots,
      showDirectionIcons: state.showDirectionIcons,
      onSelectSession: (id) => {
        state.selectedResultId = id;
        renderApp();
      },
      onDeleteHistory: handleRequestDeleteHistory,
      onClearAllHistory: handleRequestClearAllHistory,
      onRetroactiveRuleEvent: handleRetroactiveRuleEvent,
      onStartNewWalk: () => switchTab('draw'),
    });
    main.append(mountedResultView.element);
  }

  const tabs: Array<{ id: ActiveTab; label: string; badge?: string }> = [
    { id: 'draw', label: '抽選・編成' },
    {
      id: 'play',
      label: '散歩中',
      badge: state.activeSession ? '●' : undefined,
    },
    {
      id: 'map',
      label: '地図',
      badge:
        state.activeSession && state.activeSession.track.length > 0
          ? String(state.activeSession.track.length)
          : undefined,
    },
    {
      id: 'result',
      label: '結果・履歴',
      badge: state.history.length > 0 ? String(state.history.length) : undefined,
    },
  ];

  const bottomNav = el(
    'nav',
    { class: 'bottom-nav', 'aria-label': 'メインナビゲーション' },
    [
      el(
        'div',
        { class: 'bottom-nav__inner', role: 'tablist' },
        tabs.map((tab) => {
          const isActive = state.activeTab === tab.id;
          const btn = el(
            'button',
            {
              type: 'button',
              role: 'tab',
              'aria-selected': String(isActive),
              class: `tab-btn${isActive ? ' tab-btn--active' : ''}`,
            },
            [
              el('span', { class: 'tab-btn__label' }, [tab.label]),
              tab.badge
                ? el('span', { class: 'tab-btn__badge', 'aria-hidden': 'true' }, [
                    tab.badge,
                  ])
                : null,
            ],
          );
          btn.addEventListener('click', () => switchTab(tab.id));
          return btn;
        }),
      ),
    ],
  );

  root.append(header, main, bottomNav);
}

renderApp();

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register(`${import.meta.env.BASE_URL}sw.js`)
      .catch(() => {
        // Ignore registration errors in restricted contexts
      });
  });
}
