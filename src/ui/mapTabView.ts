import {
  DIFFICULTY_LABELS,
  REVEAL_MODE_LABELS,
  type FamiliarSpot,
  type GeneratedSession,
  type GeoPoint,
} from '../domain/types.ts';
import {
  formatDistance,
  getLatestTrackPoint,
  type WarpSuggestion,
} from '../domain/track.ts';
import {
  createSanpoMapView,
  type SanpoMapController,
  type UserLocationPoint,
} from '../map/mapView.ts';
import { el, requestOneShotPosition, showToast } from './dom.ts';
import { openTransitWarpModal } from './modals.ts';

export interface MapTabViewProps {
  session: GeneratedSession | null;
  familiarSpots: FamiliarSpot[];
  showDirectionIcons: boolean;
  lastKnownLocation: UserLocationPoint | null;
  pendingWarpSuggestion: WarpSuggestion | null;
  onLocationAcquired: (location: UserLocationPoint) => void;
  onRecordTrackPoint: (
    point: GeoPoint,
    meta?: { accuracyMeters?: number; source?: 'manual' | 'auto' },
  ) => void;
  onStartTransitWarp: (label?: string) => void;
  onAcceptWarpSuggestion: (label?: string) => void;
  onDismissWarpSuggestion: () => void;
  onToggleDirectionIcons: (visible: boolean) => void;
  onGoToDraw: () => void;
}

export interface MountedMapTabView {
  element: HTMLElement;
  update: (
    session: GeneratedSession | null,
    familiarSpots: FamiliarSpot[],
    warpSuggestion: WarpSuggestion | null,
  ) => void;
  cleanup: () => void;
}

export function formatHudScoreDisplay(
  session: GeneratedSession | null,
): string {
  if (!session) return '--';
  if (session.config.revealMode === 'blind_secret') {
    return '終了時に開示';
  }
  return `${session.totalScore}pt`;
}

export function mountMapTabView(props: MapTabViewProps): MountedMapTabView {
  let currentSession = props.session;
  let currentSpots = props.familiarSpots;
  let currentWarpSuggestion = props.pendingWarpSuggestion;
  let currentLocation: UserLocationPoint | null = props.lastKnownLocation;
  let mapController: SanpoMapController | null = null;
  let isUnmounted = false;

  const hudScoreVal = el('strong', { class: 'map-hud__value map-hud__value--score' }, [
    formatHudScoreDisplay(currentSession),
  ]);
  const hudDistanceVal = el('strong', { class: 'map-hud__value' }, [
    currentSession ? formatDistance(currentSession.totalDistanceMeters) : '0 m',
  ]);
  const hudMetaBadge = el('span', { class: 'badge badge--neutral' }, ['']);
  const locationStatusBadge = el('span', { class: 'badge badge--neutral' }, [
    '',
  ]);

  const mapStatusEl = el('p', { class: 'helper-text map-status' }, [
    'OpenFreeMap 読み込み中（地上鉄道・地下鉄点線・河川レイヤー強調 / 5〜10km圏目安）',
  ]);
  const warpBannerSlot = el('div', { class: 'stack' });

  const mapCanvas = el('div', {
    class: 'map-canvas map-canvas--tall',
    role: 'region',
    tabindex: '0',
    'aria-label': '散歩エリア地図（現在地・地上鉄道・地下鉄点線・河川・移動経路）',
  });

  function updateLocationBadge(loc: UserLocationPoint | null, fetching = false): void {
    if (fetching) {
      locationStatusBadge.className = 'badge badge--neutral';
      locationStatusBadge.textContent = '現在地を取得中...';
      return;
    }
    if (loc) {
      locationStatusBadge.className = 'badge badge--category';
      const accSuffix =
        loc.accuracyMeters !== undefined ? ` (±${loc.accuracyMeters}m)` : '';
      locationStatusBadge.textContent = `現在地表示中${accSuffix}`;
    } else {
      locationStatusBadge.className = 'badge badge--neutral';
      locationStatusBadge.textContent = '現在地未取得';
    }
  }

  const directionSwitch = el('input', {
    id: 'map-tab-toggle-direction',
    type: 'checkbox',
    switch: true,
    checked: props.showDirectionIcons,
  });
  directionSwitch.addEventListener('change', () => {
    const visible = directionSwitch.checked;
    mapController?.setDirectionIconsVisible(visible);
    props.onToggleDirectionIcons(visible);
  });

  const locateBtn = el(
    'button',
    { type: 'button', class: 'btn btn--primary btn--sm' },
    [currentSession ? '📍 現在地を記録・移動' : '📍 現在地を表示・移動'],
  );
  locateBtn.addEventListener('click', async () => {
    locateBtn.disabled = true;
    const prevText = locateBtn.textContent;
    locateBtn.textContent = '位置取得中...';
    updateLocationBadge(currentLocation, true);
    try {
      const pos = await requestOneShotPosition();
      const loc: UserLocationPoint = {
        lat: pos.lat,
        lng: pos.lng,
        accuracyMeters: pos.accuracyMeters,
      };
      currentLocation = loc;
      props.onLocationAcquired(loc);
      updateLocationBadge(loc);
      if (currentSession) {
        props.onRecordTrackPoint(
          { lat: pos.lat, lng: pos.lng },
          {
            accuracyMeters: pos.accuracyMeters,
            source: 'manual',
          },
        );
        showToast('現在地を表示し、経路に記録しました', 'success');
      } else {
        showToast('現在地を表示しました', 'success');
      }
      mapController?.setUserLocation(loc, true);
    } catch (err) {
      updateLocationBadge(currentLocation);
      showToast(
        err instanceof Error ? err.message : '現在地の取得に失敗しました',
        'error',
      );
    } finally {
      locateBtn.disabled = false;
      locateBtn.textContent = prevText;
    }
  });

  const warpBtn = el(
    'button',
    {
      type: 'button',
      class: 'btn btn--secondary btn--sm',
      disabled: !currentSession,
    },
    ['🚃 電車移動で区切る'],
  );
  warpBtn.addEventListener('click', () => {
    if (!currentSession) return;
    openTransitWarpModal({
      onConfirm: (label) => {
        props.onStartTransitWarp(label);
      },
    });
  });

  const fitBtn = el(
    'button',
    { type: 'button', class: 'btn btn--ghost btn--sm' },
    ['経路全体を表示'],
  );
  fitBtn.addEventListener('click', () => {
    mapController?.fitToData();
  });

  function renderWarpBanner(suggestion: WarpSuggestion | null): void {
    warpBannerSlot.innerHTML = '';
    if (!suggestion) return;

    const acceptBtn = el(
      'button',
      { type: 'button', class: 'btn btn--primary btn--sm' },
      ['電車移動区間として区切る'],
    );
    acceptBtn.addEventListener('click', () => {
      openTransitWarpModal({
        title: '🚃 電車移動区間として区切る',
        description: `直前の地点から約 ${formatDistance(suggestion.distanceMeters)} の移動を検出しました。この区間を電車移動として区切ります。`,
        confirmLabel: '区間を区切る',
        onConfirm: (label) => props.onAcceptWarpSuggestion(label),
      });
    });

    const dismissBtn = el(
      'button',
      { type: 'button', class: 'btn btn--ghost btn--sm' },
      ['徒歩のままにする'],
    );
    dismissBtn.addEventListener('click', props.onDismissWarpSuggestion);

    warpBannerSlot.append(
      el('div', { class: 'warp-prompt-banner', role: 'status' }, [
        el('p', { class: 'warp-prompt-banner__text' }, [
          `🚃 電車移動の可能性があります（約 ${formatDistance(suggestion.distanceMeters)} 移動）。区間を区切りますか？`,
        ]),
        el('div', { class: 'toolbar' }, [acceptBtn, dismissBtn]),
      ]),
    );
  }

  const idleHintSlot = el('div');

  function renderHud(
    session: GeneratedSession | null,
    warpSuggestion: WarpSuggestion | null,
  ): void {
    hudScoreVal.textContent = formatHudScoreDisplay(session);
    hudDistanceVal.textContent = session
      ? formatDistance(session.totalDistanceMeters)
      : '0 m';
    warpBtn.disabled = !session;
    locateBtn.textContent = session
      ? '📍 現在地を記録・移動'
      : '📍 現在地を表示・移動';

    if (session) {
      const warpNote =
        session.warpSegments.length > 0
          ? ` / ワープ ${session.warpSegments.length}回`
          : '';
      hudMetaBadge.textContent = `${DIFFICULTY_LABELS[session.config.difficulty]} · ${REVEAL_MODE_LABELS[session.config.revealMode]}${warpNote}`;
    } else {
      hudMetaBadge.textContent = '散歩未開始（エリア下見モード）';
    }

    idleHintSlot.innerHTML = '';
    if (!session) {
      const startLinkBtn = el(
        'button',
        { type: 'button', class: 'btn btn--secondary btn--sm' },
        ['抽選・編成タブで散歩を開始'],
      );
      startLinkBtn.addEventListener('click', props.onGoToDraw);
      idleHintSlot.append(
        el('div', { class: 'map-idle-note' }, [
          el('span', { class: 'helper-text' }, [
            '現在はエリア下見モードです。散歩を開始すると経路・スコア・距離がリアルタイム反映されます。',
          ]),
          startLinkBtn,
        ]),
      );
    }

    renderWarpBanner(warpSuggestion);
  }

  const hudOverlay = el('section', { class: 'card map-hud', 'aria-label': '現在ポイントと移動距離' }, [
    el('div', { class: 'map-hud__top' }, [
      el('div', { class: 'map-hud__metrics' }, [
        el('div', { class: 'map-hud__item' }, [
          el('span', { class: 'metric-label' }, ['現在ポイント']),
          hudScoreVal,
        ]),
        el('div', { class: 'map-hud__item' }, [
          el('span', { class: 'metric-label' }, ['移動距離（徒歩）']),
          hudDistanceVal,
        ]),
      ]),
      el('div', { class: 'rule-card__badges' }, [
        locationStatusBadge,
        hudMetaBadge,
      ]),
    ]),
    el('div', { class: 'toolbar' }, [locateBtn, warpBtn, fitBtn]),
    warpBannerSlot,
  ]);

  const mapCard = el('section', { class: 'card map-card' }, [
    el('div', { class: 'map-toolbar' }, [
      el('div', { class: 'map-legend' }, [
        el('span', { class: 'legend-item' }, [
          el('span', {
            class: 'legend-dot legend-dot--user',
            'aria-hidden': 'true',
          }),
          '現在地',
        ]),
        el('span', { class: 'legend-item' }, [
          el('span', {
            class: 'legend-swatch legend-swatch--rail',
            'aria-hidden': 'true',
          }),
          '地上鉄道',
        ]),
        el('span', { class: 'legend-item' }, [
          el('span', {
            class: 'legend-swatch legend-swatch--subway',
            'aria-hidden': 'true',
          }),
          '地下鉄（点線）',
        ]),
        el('span', { class: 'legend-item' }, [
          el('span', {
            class: 'legend-swatch legend-swatch--water',
            'aria-hidden': 'true',
          }),
          '河川・水辺',
        ]),
        el('span', { class: 'legend-item' }, [
          el('span', {
            class: 'legend-swatch legend-swatch--track',
            'aria-hidden': 'true',
          }),
          '徒歩経路',
        ]),
        el('span', { class: 'legend-item' }, [
          el('span', {
            class: 'legend-swatch legend-swatch--warp',
            'aria-hidden': 'true',
          }),
          '電車移動区間',
        ]),
      ]),
      el('label', { class: 'toggle-control', for: 'map-tab-toggle-direction' }, [
        directionSwitch,
        el('span', {}, ['進行方向アイコン']),
      ]),
    ]),
    mapCanvas,
    mapStatusEl,
    idleHintSlot,
  ]);

  renderHud(currentSession, currentWarpSuggestion);
  updateLocationBadge(currentLocation);

  const root = el('div', { class: 'view-stack' }, [hudOverlay, mapCard]);

  window.requestAnimationFrame(() => {
    if (!mapCanvas.isConnected || isUnmounted) return;
    try {
      const latest = currentSession
        ? getLatestTrackPoint(currentSession)
        : undefined;
      const initialUserLoc: UserLocationPoint | undefined =
        currentLocation ??
        (latest
          ? {
              lat: latest.lat,
              lng: latest.lng,
              accuracyMeters: latest.accuracyMeters,
            }
          : undefined);

      mapController = createSanpoMapView({
        container: mapCanvas,
        initialCenter: initialUserLoc,
        initialUserLocation: initialUserLoc,
        initialSpots: currentSpots,
        initialTrack: currentSession?.track ?? [],
        initialWarpSegments: currentSession?.warpSegments ?? [],
        initialEventPins: currentSession?.eventLogs ?? [],
        showDirectionIcons: props.showDirectionIcons,
        enableGeolocateControl: true,
        onStatusChange: (msg) => {
          mapStatusEl.textContent = msg;
        },
        onGeolocate: (loc) => {
          currentLocation = loc;
          props.onLocationAcquired(loc);
          updateLocationBadge(loc);
        },
      });

      // Automatically attempt a gentle one-shot current location fetch on tab open
      // so the blue current-location dot appears immediately when geolocation is permitted.
      updateLocationBadge(currentLocation, true);
      requestOneShotPosition()
        .then((pos) => {
          if (isUnmounted) return;
          const loc: UserLocationPoint = {
            lat: pos.lat,
            lng: pos.lng,
            accuracyMeters: pos.accuracyMeters,
          };
          const hadLocation = Boolean(currentLocation);
          currentLocation = loc;
          props.onLocationAcquired(loc);
          updateLocationBadge(loc);
          mapController?.setUserLocation(loc, !hadLocation);
        })
        .catch(() => {
          if (isUnmounted) return;
          updateLocationBadge(currentLocation);
        });
    } catch {
      mapStatusEl.textContent =
        'この環境では WebGL 地図を初期化できませんでした（ルール判定は引き続き利用できます）';
    }
  });

  return {
    element: root,
    update(
      nextSession: GeneratedSession | null,
      nextSpots: FamiliarSpot[],
      nextWarpSuggestion: WarpSuggestion | null,
    ) {
      currentSession = nextSession;
      currentSpots = nextSpots;
      currentWarpSuggestion = nextWarpSuggestion;
      renderHud(nextSession, nextWarpSuggestion);
      mapController?.setFamiliarSpots(nextSpots);
      if (nextSession) {
        mapController?.setTrackData(
          nextSession.track,
          nextSession.warpSegments,
        );
        mapController?.setEventPins(nextSession.eventLogs);
      } else {
        mapController?.setTrackData([], []);
        mapController?.setEventPins([]);
      }
    },
    cleanup() {
      isUnmounted = true;
      mapController?.destroy();
      mapController = null;
    },
  };
}
