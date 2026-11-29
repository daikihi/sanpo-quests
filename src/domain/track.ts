import {
  type GeneratedSession,
  type GeoPoint,
  type QuestEventKind,
  type QuestEventLog,
  type RuleEventPayload,
  type TrackPoint,
  type WarpSegment,
} from './types.ts';
import {
  calculateHaversineDistanceMeters,
  evaluateRuleEvent,
} from './evaluator.ts';
import { buildHandoffHint } from './generator.ts';
import { calculateTotalScore } from './scorer.ts';

export const MIN_AUTO_SAMPLE_DISTANCE_METERS = 35;
export const MIN_AUTO_SAMPLE_INTERVAL_MS = 20_000;
export const MIN_DEDUPE_DISTANCE_METERS = 3;
export const MAX_ACCURACY_METERS = 80;

export const WARP_DETECT_MIN_DISTANCE_METERS = 600;
export const WARP_DETECT_MIN_SPEED_MPS = 6.5; // ~23.4 km/h
export const WARP_DETECT_LARGE_JUMP_METERS = 1500;

export function formatDistance(meters: number): string {
  const safe = Number.isFinite(meters) ? Math.max(0, meters) : 0;
  if (safe < 1000) {
    return `${Math.round(safe)} m`;
  }
  return `${(safe / 1000).toFixed(2)} km`;
}

/**
 * Sums Haversine distances between consecutive points sharing the same segmentIndex.
 * Transit/warp breaks increment segmentIndex so train jumps are never counted as walking distance.
 */
export function calculateTrackDistanceMeters(
  track: readonly TrackPoint[],
): number {
  if (track.length < 2) return 0;
  let total = 0;
  for (let i = 1; i < track.length; i++) {
    const prev = track[i - 1];
    const curr = track[i];
    if (prev.segmentIndex !== curr.segmentIndex) {
      continue;
    }
    total += calculateHaversineDistanceMeters(prev, curr);
  }
  return Math.round(total);
}

export function getCurrentSegmentIndex(session: GeneratedSession): number {
  const lastTrackSeg =
    session.track.length > 0
      ? session.track[session.track.length - 1].segmentIndex
      : 0;
  const lastWarpSeg =
    session.warpSegments.length > 0
      ? session.warpSegments[session.warpSegments.length - 1].toSegmentIndex
      : 0;
  return Math.max(lastTrackSeg, lastWarpSeg);
}

export function getLatestTrackPoint(
  session: GeneratedSession,
): TrackPoint | undefined {
  return session.track.length > 0
    ? session.track[session.track.length - 1]
    : undefined;
}

export interface WarpDetectionResult {
  suspected: boolean;
  distanceMeters: number;
  speedMps: number;
}

/**
 * Advisory detector for possible transit/warp jumps.
 * Never deletes or splits track points automatically — returns a suggestion for user confirmation.
 */
export function detectPotentialWarp(
  prev: TrackPoint,
  next: GeoPoint,
  nextTimestampIso: string,
): WarpDetectionResult {
  const distanceMeters = Math.round(
    calculateHaversineDistanceMeters(prev, next),
  );
  const prevMs = Date.parse(prev.timestamp);
  const nextMs = Date.parse(nextTimestampIso);
  const elapsedSec =
    Number.isFinite(prevMs) && Number.isFinite(nextMs)
      ? Math.max(1, (nextMs - prevMs) / 1000)
      : 60;
  const speedMps = distanceMeters / elapsedSec;

  const suspected =
    distanceMeters >= WARP_DETECT_LARGE_JUMP_METERS ||
    (distanceMeters >= WARP_DETECT_MIN_DISTANCE_METERS &&
      speedMps >= WARP_DETECT_MIN_SPEED_MPS);

  return { suspected, distanceMeters, speedMps };
}

export interface WarpSuggestion {
  pointIndex: number;
  distanceMeters: number;
  speedMps: number;
  fromPoint: GeoPoint;
  toPoint: GeoPoint;
}

export interface AppendTrackOptions {
  timestamp?: string;
  accuracyMeters?: number;
  source?: TrackPoint['source'];
  force?: boolean;
}

export interface AppendTrackResult {
  session: GeneratedSession;
  added: boolean;
  skippedReason?: 'low_accuracy' | 'too_close' | 'too_soon';
  warpSuggestion?: WarpSuggestion;
}

export function appendTrackPointToSession(
  session: GeneratedSession,
  point: GeoPoint,
  options: AppendTrackOptions = {},
): AppendTrackResult {
  const {
    timestamp = new Date().toISOString(),
    accuracyMeters,
    source = 'manual',
    force = false,
  } = options;

  if (
    !force &&
    accuracyMeters !== undefined &&
    accuracyMeters > MAX_ACCURACY_METERS
  ) {
    return { session, added: false, skippedReason: 'low_accuracy' };
  }

  const currentSegmentIndex = getCurrentSegmentIndex(session);
  const prev = getLatestTrackPoint(session);

  if (prev && prev.segmentIndex === currentSegmentIndex && !force) {
    const dist = calculateHaversineDistanceMeters(prev, point);
    if (dist < MIN_DEDUPE_DISTANCE_METERS) {
      return { session, added: false, skippedReason: 'too_close' };
    }

    if (source === 'auto') {
      const prevMs = Date.parse(prev.timestamp);
      const currMs = Date.parse(timestamp);
      const elapsedMs =
        Number.isFinite(prevMs) && Number.isFinite(currMs)
          ? Math.max(0, currMs - prevMs)
          : MIN_AUTO_SAMPLE_INTERVAL_MS;

      if (elapsedMs < MIN_AUTO_SAMPLE_INTERVAL_MS) {
        return { session, added: false, skippedReason: 'too_soon' };
      }
      if (dist < MIN_AUTO_SAMPLE_DISTANCE_METERS) {
        return { session, added: false, skippedReason: 'too_close' };
      }
    }
  }

  const newPoint: TrackPoint = {
    lat: point.lat,
    lng: point.lng,
    timestamp,
    segmentIndex: currentSegmentIndex,
    accuracyMeters,
    source,
  };

  let warpSuggestion: WarpSuggestion | undefined;
  if (prev && prev.segmentIndex === currentSegmentIndex) {
    const detected = detectPotentialWarp(prev, point, timestamp);
    if (detected.suspected) {
      warpSuggestion = {
        pointIndex: session.track.length,
        distanceMeters: detected.distanceMeters,
        speedMps: detected.speedMps,
        fromPoint: { lat: prev.lat, lng: prev.lng },
        toPoint: { lat: point.lat, lng: point.lng },
      };
    }
  }

  // Backfill toPoint on the latest warp segment if this is the first point of the new segment
  const nextWarps = session.warpSegments.map((warp, idx) => {
    if (
      idx === session.warpSegments.length - 1 &&
      warp.toSegmentIndex === currentSegmentIndex &&
      !warp.toPoint
    ) {
      return {
        ...warp,
        toPoint: { lat: point.lat, lng: point.lng },
        detectedDistanceMeters: warp.fromPoint
          ? Math.round(calculateHaversineDistanceMeters(warp.fromPoint, point))
          : warp.detectedDistanceMeters,
      };
    }
    return warp;
  });

  const nextTrack = [...session.track, newPoint];
  const totalDistanceMeters = calculateTrackDistanceMeters(nextTrack);

  return {
    session: {
      ...session,
      track: nextTrack,
      warpSegments: nextWarps,
      totalDistanceMeters,
    },
    added: true,
    warpSuggestion,
  };
}

export interface StartTransitWarpOptions {
  label?: string;
  timestamp?: string;
  fromPoint?: GeoPoint;
  source?: 'user' | 'prompted';
}

/**
 * User-initiated transit break ("ここから電車移動").
 * Increments the active segment index so subsequent GPS points form a new walking segment.
 */
export function startTransitWarpSegment(
  session: GeneratedSession,
  options: StartTransitWarpOptions = {},
): GeneratedSession {
  const {
    label,
    timestamp = new Date().toISOString(),
    source = 'user',
  } = options;
  const trimmedLabel = label?.trim() || undefined;
  const fromSegmentIndex = getCurrentSegmentIndex(session);
  const toSegmentIndex = fromSegmentIndex + 1;
  const latest = getLatestTrackPoint(session);
  const fromPoint =
    options.fromPoint ??
    (latest ? { lat: latest.lat, lng: latest.lng } : undefined);

  const warpId = `warp-${Date.parse(timestamp) || Date.now()}-${toSegmentIndex}`;
  const warp: WarpSegment = {
    id: warpId,
    timestamp,
    fromSegmentIndex,
    toSegmentIndex,
    label: trimmedLabel,
    fromPoint,
    source,
  };

  const eventLog: QuestEventLog = {
    id: `ev-${warpId}`,
    kind: 'warp',
    timestamp,
    scoreDelta: 0,
    detail: trimmedLabel
      ? `電車移動で区間を区切りました（${trimmedLabel}）`
      : '電車移動で区間を区切りました',
    point: fromPoint,
    note: trimmedLabel,
  };

  return {
    ...session,
    warpSegments: [...session.warpSegments, warp],
    eventLogs: [...session.eventLogs, eventLog],
  };
}

export interface SplitTrackAtPointOptions {
  label?: string;
  timestamp?: string;
  source?: 'user' | 'prompted';
}

/**
 * Retroactively splits the track right before `pointIndex` when the user accepts
 * a transit-warp confirmation prompt. Excludes the jump from walking distance without deleting points.
 */
export function splitTrackAtPoint(
  session: GeneratedSession,
  pointIndex: number,
  options: SplitTrackAtPointOptions = {},
): GeneratedSession {
  if (pointIndex < 1 || pointIndex >= session.track.length) {
    return session;
  }

  const prev = session.track[pointIndex - 1];
  const curr = session.track[pointIndex];
  if (prev.segmentIndex !== curr.segmentIndex) {
    return session;
  }

  const {
    label,
    timestamp = curr.timestamp,
    source = 'prompted',
  } = options;
  const trimmedLabel = label?.trim() || undefined;
  const fromSegmentIndex = prev.segmentIndex;
  const toSegmentIndex = fromSegmentIndex + 1;

  const nextTrack = session.track.map((pt, idx) =>
    idx >= pointIndex ? { ...pt, segmentIndex: pt.segmentIndex + 1 } : pt,
  );

  const shiftedWarps = session.warpSegments.map((w) =>
    w.fromSegmentIndex >= toSegmentIndex
      ? {
          ...w,
          fromSegmentIndex: w.fromSegmentIndex + 1,
          toSegmentIndex: w.toSegmentIndex + 1,
        }
      : w,
  );

  const detectedDistanceMeters = Math.round(
    calculateHaversineDistanceMeters(prev, curr),
  );
  const warpId = `warp-split-${Date.parse(timestamp) || Date.now()}-${toSegmentIndex}`;
  const newWarp: WarpSegment = {
    id: warpId,
    timestamp,
    fromSegmentIndex,
    toSegmentIndex,
    label: trimmedLabel,
    fromPoint: { lat: prev.lat, lng: prev.lng },
    toPoint: { lat: curr.lat, lng: curr.lng },
    detectedDistanceMeters,
    source,
  };

  const nextWarps = [...shiftedWarps, newWarp].sort(
    (a, b) => a.fromSegmentIndex - b.fromSegmentIndex,
  );

  const eventLog: QuestEventLog = {
    id: `ev-${warpId}`,
    kind: 'warp',
    timestamp,
    scoreDelta: 0,
    detail: trimmedLabel
      ? `電車移動区間として区切りました（${trimmedLabel} / 約${formatDistance(detectedDistanceMeters)}）`
      : `電車移動区間として区切りました（約${formatDistance(detectedDistanceMeters)}）`,
    point: { lat: curr.lat, lng: curr.lng },
    note: trimmedLabel,
  };

  return {
    ...session,
    track: nextTrack,
    warpSegments: nextWarps,
    eventLogs: [...session.eventLogs, eventLog],
    totalDistanceMeters: calculateTrackDistanceMeters(nextTrack),
  };
}

function mapRuleEventToQuestKind(
  entryType: Exclude<RuleEventPayload['type'], 'UNDO_LAST'>,
  scoreDelta: number,
  bonusApplied: number,
  penaltyApplied: number,
): QuestEventKind {
  if (entryType === 'MARK_BONUS' || (bonusApplied > 0 && penaltyApplied === 0)) {
    return 'bonus';
  }
  if (
    entryType === 'MARK_PENALTY' ||
    (penaltyApplied > 0 && bonusApplied === 0)
  ) {
    return 'penalty';
  }
  if (entryType === 'INCREMENT_COUNTER') return 'counter';
  if (entryType === 'LOCATION_CHECK') return 'location_check';
  return scoreDelta > 0 ? 'bonus' : scoreDelta < 0 ? 'penalty' : 'session_complete';
}

/**
 * Evaluates a rule event on a session, records a unified QuestEventLog (with optional coordinates),
 * and optionally appends the event coordinate to the walking track.
 */
export function recordRuleEventInSession(
  session: GeneratedSession,
  ruleId: string,
  event: RuleEventPayload,
): GeneratedSession {
  const rule =
    session.rules.find((r) => r.ruleId === ruleId) ??
    session.retiredRules.find((r) => r.ruleId === ruleId);
  const currentProgress = session.progress[ruleId];
  if (!rule || !currentProgress) return session;

  const updatedProgress = evaluateRuleEvent(rule, currentProgress, event);
  const nextProgress = {
    ...session.progress,
    [ruleId]: updatedProgress,
  };

  let nextEventLogs = [...session.eventLogs];

  if (event.type === 'UNDO_LAST') {
    if (updatedProgress.history.length < currentProgress.history.length) {
      // Remove the latest rule event log matching this ruleId (excluding refill logs)
      for (let i = nextEventLogs.length - 1; i >= 0; i--) {
        const log = nextEventLogs[i];
        if (
          log.ruleId === ruleId &&
          log.kind !== 'refill_add' &&
          log.kind !== 'refill_swap'
        ) {
          nextEventLogs.splice(i, 1);
          break;
        }
      }
    }
  } else if (updatedProgress.history.length > currentProgress.history.length) {
    const latestEntry =
      updatedProgress.history[updatedProgress.history.length - 1];
    const kind = mapRuleEventToQuestKind(
      latestEntry.type,
      latestEntry.scoreDelta,
      latestEntry.bonusApplied,
      latestEntry.penaltyApplied,
    );
    nextEventLogs.push({
      id: `ev-${ruleId}-${latestEntry.timestamp}-${nextEventLogs.length}`,
      kind,
      timestamp: latestEntry.timestamp,
      ruleId: rule.ruleId,
      ruleTitle: rule.title,
      scoreDelta: latestEntry.scoreDelta,
      detail: latestEntry.detail ?? rule.title,
      point: latestEntry.point,
      note: event.note,
    });
  }

  const totalScore = calculateTotalScore(
    session.baseScore,
    nextProgress,
    session.refillPenaltyTotal ?? 0,
  );

  let nextSession: GeneratedSession = {
    ...session,
    progress: nextProgress,
    eventLogs: nextEventLogs,
    totalScore,
    handoffHint: buildHandoffHint(session.config, session.rules, totalScore),
  };

  if (event.type !== 'UNDO_LAST' && event.point) {
    const tracked = appendTrackPointToSession(nextSession, event.point, {
      timestamp: event.timestamp,
      source: 'event',
    });
    nextSession = tracked.session;
  }

  return nextSession;
}

export function recordMemoEventInSession(
  session: GeneratedSession,
  note: string,
  options: { point?: GeoPoint; timestamp?: string } = {},
): GeneratedSession {
  const trimmed = note.trim();
  if (!trimmed) return session;

  const timestamp = options.timestamp ?? new Date().toISOString();
  const eventLog: QuestEventLog = {
    id: `ev-memo-${Date.parse(timestamp) || Date.now()}-${session.eventLogs.length}`,
    kind: 'memo',
    timestamp,
    scoreDelta: 0,
    detail: trimmed,
    point: options.point,
    note: trimmed,
  };

  let nextSession: GeneratedSession = {
    ...session,
    eventLogs: [...session.eventLogs, eventLog],
  };

  if (options.point) {
    const tracked = appendTrackPointToSession(nextSession, options.point, {
      timestamp,
      source: 'memo',
    });
    nextSession = tracked.session;
  }

  return nextSession;
}
