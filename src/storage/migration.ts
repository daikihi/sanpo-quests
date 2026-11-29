import {
  MAX_RULE_COUNT,
  MIN_RULE_COUNT,
  type Difficulty,
  type GeneratedSession,
  type GeoPoint,
  type QuestEventKind,
  type QuestEventLog,
  type RefillRecord,
  type ResolvedRule,
  type RevealMode,
  type RuleCategory,
  type RuleEventLogEntry,
  type RuleProgressState,
  type SessionConfig,
  type TrackPoint,
  type WalkMode,
  type WarpSegment,
} from '../domain/types.ts';
import {
  SESSION_SCHEMA_VERSION,
  buildHandoffHint,
  createInitialProgress,
} from '../domain/generator.ts';
import { calculateTotalScore } from '../domain/scorer.ts';
import { calculateTrackDistanceMeters } from '../domain/track.ts';

export type MigrateSessionResult =
  | { ok: true; session: GeneratedSession }
  | { ok: false; error: string };

const VALID_DIFFICULTIES: readonly Difficulty[] = ['light', 'standard', 'hard'];
const VALID_REVEAL_MODES: readonly RevealMode[] = [
  'open',
  'blind_hint',
  'blind_secret',
];
const VALID_WALK_MODES: readonly WalkMode[] = ['solo', 'pair'];
const VALID_CATEGORIES: readonly RuleCategory[] = [
  'route',
  'waypoint',
  'constraint',
  'pace_style',
  'time_area',
];
const VALID_QUEST_EVENT_KINDS: readonly QuestEventKind[] = [
  'bonus',
  'penalty',
  'counter',
  'location_check',
  'session_complete',
  'refill_add',
  'refill_swap',
  'memo',
  'warp',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseGeoPoint(value: unknown): GeoPoint | undefined {
  if (!isRecord(value)) return undefined;
  if (
    typeof value.lat !== 'number' ||
    !Number.isFinite(value.lat) ||
    value.lat < -90 ||
    value.lat > 90
  ) {
    return undefined;
  }
  if (
    typeof value.lng !== 'number' ||
    !Number.isFinite(value.lng) ||
    value.lng < -180 ||
    value.lng > 180
  ) {
    return undefined;
  }
  return { lat: value.lat, lng: value.lng };
}

function isValidSessionConfig(value: unknown): value is SessionConfig {
  if (!isRecord(value)) return false;
  if (
    typeof value.ruleCount !== 'number' ||
    !Number.isInteger(value.ruleCount) ||
    value.ruleCount < MIN_RULE_COUNT ||
    value.ruleCount > MAX_RULE_COUNT
  ) {
    return false;
  }
  if (!VALID_DIFFICULTIES.includes(value.difficulty as Difficulty)) return false;
  if (!VALID_REVEAL_MODES.includes(value.revealMode as RevealMode)) return false;
  if (!VALID_WALK_MODES.includes(value.walkMode as WalkMode)) return false;
  if (!Array.isArray(value.excludedCategories)) return false;
  if (
    !value.excludedCategories.every((cat) =>
      VALID_CATEGORIES.includes(cat as RuleCategory),
    )
  ) {
    return false;
  }
  return true;
}

function isValidResolvedRule(rule: unknown): rule is ResolvedRule {
  return (
    isRecord(rule) &&
    typeof rule.ruleId === 'string' &&
    rule.ruleId.length > 0 &&
    typeof rule.title === 'string' &&
    typeof rule.hintTitle === 'string' &&
    typeof rule.unitBonus === 'number' &&
    Number.isFinite(rule.unitBonus) &&
    typeof rule.unitPenalty === 'number' &&
    Number.isFinite(rule.unitPenalty) &&
    isRecord(rule.evaluator) &&
    typeof rule.evaluator.kind === 'string'
  );
}

function normalizeRuleHistory(raw: unknown): RuleEventLogEntry[] {
  if (!Array.isArray(raw)) return [];
  const result: RuleEventLogEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (typeof item.type !== 'string' || typeof item.timestamp !== 'string') {
      continue;
    }
    if (
      typeof item.bonusApplied !== 'number' ||
      typeof item.penaltyApplied !== 'number' ||
      typeof item.counterDelta !== 'number' ||
      typeof item.scoreDelta !== 'number'
    ) {
      continue;
    }
    const point = parseGeoPoint(item.point);
    result.push({
      type: item.type as RuleEventLogEntry['type'],
      timestamp: item.timestamp,
      bonusApplied: item.bonusApplied,
      penaltyApplied: item.penaltyApplied,
      counterDelta: item.counterDelta,
      scoreDelta: item.scoreDelta,
      detail: typeof item.detail === 'string' ? item.detail : undefined,
      locationResult: isRecord(item.locationResult)
        ? (item.locationResult as unknown as RuleEventLogEntry['locationResult'])
        : undefined,
      point,
    });
  }
  return result;
}

function normalizeTrack(raw: unknown): TrackPoint[] {
  if (!Array.isArray(raw)) return [];
  const result: TrackPoint[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const pt = parseGeoPoint(item);
    if (!pt) continue;
    const timestamp =
      typeof item.timestamp === 'string'
        ? item.timestamp
        : new Date(0).toISOString();
    const segmentIndex =
      typeof item.segmentIndex === 'number' &&
      Number.isInteger(item.segmentIndex) &&
      item.segmentIndex >= 0
        ? item.segmentIndex
        : 0;
    const accuracyMeters =
      typeof item.accuracyMeters === 'number' &&
      Number.isFinite(item.accuracyMeters) &&
      item.accuracyMeters >= 0
        ? item.accuracyMeters
        : undefined;
    const source =
      item.source === 'manual' ||
      item.source === 'event' ||
      item.source === 'auto' ||
      item.source === 'memo'
        ? item.source
        : undefined;
    result.push({
      lat: pt.lat,
      lng: pt.lng,
      timestamp,
      segmentIndex,
      accuracyMeters,
      source,
    });
  }
  return result;
}

function normalizeWarpSegments(raw: unknown): WarpSegment[] {
  if (!Array.isArray(raw)) return [];
  const result: WarpSegment[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (
      typeof item.id !== 'string' ||
      typeof item.timestamp !== 'string' ||
      typeof item.fromSegmentIndex !== 'number' ||
      typeof item.toSegmentIndex !== 'number'
    ) {
      continue;
    }
    result.push({
      id: item.id,
      timestamp: item.timestamp,
      fromSegmentIndex: item.fromSegmentIndex,
      toSegmentIndex: item.toSegmentIndex,
      label: typeof item.label === 'string' ? item.label : undefined,
      fromPoint: parseGeoPoint(item.fromPoint),
      toPoint: parseGeoPoint(item.toPoint),
      detectedDistanceMeters:
        typeof item.detectedDistanceMeters === 'number' &&
        Number.isFinite(item.detectedDistanceMeters)
          ? item.detectedDistanceMeters
          : undefined,
      source: item.source === 'prompted' ? 'prompted' : 'user',
    });
  }
  return result;
}

function normalizeEventLogs(raw: unknown): QuestEventLog[] {
  if (!Array.isArray(raw)) return [];
  const result: QuestEventLog[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (
      typeof item.id !== 'string' ||
      typeof item.timestamp !== 'string' ||
      typeof item.detail !== 'string' ||
      !VALID_QUEST_EVENT_KINDS.includes(item.kind as QuestEventKind)
    ) {
      continue;
    }
    result.push({
      id: item.id,
      kind: item.kind as QuestEventKind,
      timestamp: item.timestamp,
      ruleId: typeof item.ruleId === 'string' ? item.ruleId : undefined,
      ruleTitle: typeof item.ruleTitle === 'string' ? item.ruleTitle : undefined,
      scoreDelta:
        typeof item.scoreDelta === 'number' && Number.isFinite(item.scoreDelta)
          ? item.scoreDelta
          : 0,
      detail: item.detail,
      point: parseGeoPoint(item.point),
      note: typeof item.note === 'string' ? item.note : undefined,
    });
  }
  return result;
}

function normalizeRefillHistory(raw: unknown): RefillRecord[] {
  if (!Array.isArray(raw)) return [];
  const result: RefillRecord[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (
      typeof item.id !== 'string' ||
      (item.action !== 'add' && item.action !== 'swap') ||
      typeof item.timestamp !== 'string' ||
      typeof item.addedRuleId !== 'string' ||
      typeof item.addedRuleTitle !== 'string'
    ) {
      continue;
    }
    result.push({
      id: item.id,
      action: item.action,
      timestamp: item.timestamp,
      addedRuleId: item.addedRuleId,
      addedRuleTitle: item.addedRuleTitle,
      replacedRuleId:
        typeof item.replacedRuleId === 'string'
          ? item.replacedRuleId
          : undefined,
      replacedRuleTitle:
        typeof item.replacedRuleTitle === 'string'
          ? item.replacedRuleTitle
          : undefined,
      penaltyApplied:
        typeof item.penaltyApplied === 'number' &&
        Number.isFinite(item.penaltyApplied)
          ? item.penaltyApplied
          : 0,
      remainingPendingBefore:
        typeof item.remainingPendingBefore === 'number' &&
        Number.isFinite(item.remainingPendingBefore)
          ? item.remainingPendingBefore
          : 0,
      point: parseGeoPoint(item.point),
    });
  }
  return result;
}

function normalizeRetiredRules(raw: unknown): ResolvedRule[] {
  if (!Array.isArray(raw)) return [];
  const result: ResolvedRule[] = [];
  for (const item of raw) {
    if (isValidResolvedRule(item)) {
      result.push(item);
    }
  }
  return result;
}

/**
 * Safely validates and migrates any v0.1 or v0.2 session payload.
 * Missing v0.2 fields (track, eventLogs, refillHistory, warpSegments, retiredRules, etc.)
 * are safely defaulted and malformed array items are skipped rather than throwing errors.
 */
export function migrateSessionObject(value: unknown): MigrateSessionResult {
  if (!isRecord(value)) {
    return {
      ok: false,
      error: 'JSON のルートはオブジェクトである必要があります。',
    };
  }
  if (typeof value.id !== 'string' || value.id.trim().length === 0) {
    return { ok: false, error: 'セッション ID (id) が不正です。' };
  }
  if (!isValidSessionConfig(value.config)) {
    return { ok: false, error: 'セッション設定 (config) の形式が不正です。' };
  }
  if (!Array.isArray(value.rules) || value.rules.length === 0) {
    return { ok: false, error: 'ルール一覧 (rules) が空または不正です。' };
  }

  for (const rule of value.rules) {
    if (!isValidResolvedRule(rule)) {
      return {
        ok: false,
        error: 'ルール定義 (rules[]) に必須項目が不足しています。',
      };
    }
  }

  const rules = value.rules as ResolvedRule[];
  const retiredRules = normalizeRetiredRules(value.retiredRules);
  const baseScore =
    typeof value.baseScore === 'number' && Number.isFinite(value.baseScore)
      ? value.baseScore
      : 100;

  const rawProgress = isRecord(value.progress) ? value.progress : {};
  const progress: Record<string, RuleProgressState> = {};

  const allKnownRuleIds = new Set<string>([
    ...rules.map((r) => r.ruleId),
    ...retiredRules.map((r) => r.ruleId),
  ]);

  for (const ruleId of allKnownRuleIds) {
    const existing = rawProgress[ruleId];
    if (
      isRecord(existing) &&
      typeof existing.bonusCount === 'number' &&
      typeof existing.penaltyCount === 'number' &&
      typeof existing.counterValue === 'number' &&
      typeof existing.scoreDelta === 'number'
    ) {
      progress[ruleId] = {
        ruleId,
        bonusCount: existing.bonusCount,
        penaltyCount: existing.penaltyCount,
        counterValue: existing.counterValue,
        scoreDelta: existing.scoreDelta,
        evaluated: Boolean(existing.evaluated),
        lastCheckDetail:
          typeof existing.lastCheckDetail === 'string'
            ? existing.lastCheckDetail
            : undefined,
        history: normalizeRuleHistory(existing.history),
      };
    } else {
      progress[ruleId] = createInitialProgress(ruleId);
    }
  }

  const track = normalizeTrack(value.track);
  const warpSegments = normalizeWarpSegments(value.warpSegments);
  const eventLogs = normalizeEventLogs(value.eventLogs);
  const refillHistory = normalizeRefillHistory(value.refillHistory);

  const computedRefillPenalty = refillHistory.reduce(
    (sum, r) => sum + r.penaltyApplied,
    0,
  );
  const refillPenaltyTotal =
    typeof value.refillPenaltyTotal === 'number' &&
    Number.isFinite(value.refillPenaltyTotal)
      ? value.refillPenaltyTotal
      : computedRefillPenalty;

  const totalDistanceMeters =
    typeof value.totalDistanceMeters === 'number' &&
    Number.isFinite(value.totalDistanceMeters) &&
    value.totalDistanceMeters >= 0
      ? value.totalDistanceMeters
      : calculateTrackDistanceMeters(track);

  const totalScore = calculateTotalScore(
    baseScore,
    progress,
    refillPenaltyTotal,
  );

  const status =
    value.status === 'draft' ||
    value.status === 'active' ||
    value.status === 'completed'
      ? value.status
      : 'draft';

  const session: GeneratedSession = {
    id: value.id,
    schemaVersion: SESSION_SCHEMA_VERSION,
    createdAt:
      typeof value.createdAt === 'string'
        ? value.createdAt
        : new Date().toISOString(),
    startedAt:
      typeof value.startedAt === 'string' ? value.startedAt : undefined,
    completedAt:
      typeof value.completedAt === 'string' ? value.completedAt : undefined,
    status,
    config: {
      ...value.config,
      excludedCategories: [...value.config.excludedCategories],
    },
    baseScore,
    rules,
    retiredRules,
    progress,
    memo: typeof value.memo === 'string' ? value.memo : '',
    totalScore,
    track,
    totalDistanceMeters,
    warpSegments,
    eventLogs,
    refillHistory,
    refillPenaltyTotal,
    handoffHint: buildHandoffHint(value.config, rules, totalScore),
  };

  return { ok: true, session };
}
