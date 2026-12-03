import {
  DIFFICULTY_LABELS,
  MAX_RULE_COUNT,
  MIN_RULE_COUNT,
  REVEAL_MODE_LABELS,
  WALK_MODE_LABELS,
  type Difficulty,
  type FamiliarSpot,
  type GeneratedSession,
  type RevealMode,
  type RuleCategory,
  type RuleDefinition,
  type SessionConfig,
  type WalkMode,
} from '../domain/types.ts';
import {
  SESSION_SCHEMA_VERSION,
  buildHandoffHint,
} from '../domain/generator.ts';
import {
  calculateTotalScore,
  formatRuleScoreSummary,
} from '../domain/scorer.ts';
import { formatDistance } from '../domain/track.ts';
import {
  migrateSessionObject,
  type MigrateSessionResult,
} from './migration.ts';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const STORAGE_KEYS = {
  ACTIVE_SESSION: 'sanpo-quests:active-session',
  SESSION_HISTORY: 'sanpo-quests:session-history',
  RECENT_RULE_IDS: 'sanpo-quests:recent-rule-ids',
  FAMILIAR_SPOTS: 'sanpo-quests:familiar-spots',
  CUSTOM_RULES: 'sanpo-quests:custom-rules',
  LAST_CONFIG: 'sanpo-quests:last-config',
} as const;

const MAX_HISTORY_ITEMS = 50;
const MAX_RECENT_RULE_IDS = 12;

export function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

const fallbackMemoryStorage = createMemoryStorage();

function resolveStorage(storage?: StorageLike): StorageLike {
  if (storage) return storage;
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Restricted storage context
  }
  return fallbackMemoryStorage;
}

function readJson<T>(storage: StorageLike, key: string, fallback: T): T {
  try {
    const raw = storage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJson(storage: StorageLike, key: string, value: unknown): void {
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors cleanly
  }
}

// --- Active Session ---

export function saveActiveSession(
  session: GeneratedSession,
  storage?: StorageLike,
): void {
  writeJson(resolveStorage(storage), STORAGE_KEYS.ACTIVE_SESSION, session);
}

export function loadActiveSession(
  storage?: StorageLike,
): GeneratedSession | null {
  const raw = readJson<unknown>(
    resolveStorage(storage),
    STORAGE_KEYS.ACTIVE_SESSION,
    null,
  );
  if (!raw) return null;
  const validated = validateSessionObject(raw);
  return validated.ok ? validated.session : null;
}

export function clearActiveSession(storage?: StorageLike): void {
  resolveStorage(storage).removeItem(STORAGE_KEYS.ACTIVE_SESSION);
}

// --- Completed History ---

export function loadSessionHistory(
  storage?: StorageLike,
): GeneratedSession[] {
  const list = readJson<unknown[]>(
    resolveStorage(storage),
    STORAGE_KEYS.SESSION_HISTORY,
    [],
  );
  if (!Array.isArray(list)) return [];
  const valid: GeneratedSession[] = [];
  for (const item of list) {
    const res = validateSessionObject(item);
    if (res.ok) valid.push(res.session);
  }
  return valid;
}

export function appendCompletedSession(
  session: GeneratedSession,
  storage?: StorageLike,
): GeneratedSession[] {
  const store = resolveStorage(storage);
  const existing = loadSessionHistory(store).filter((s) => s.id !== session.id);
  const next = [session, ...existing].slice(0, MAX_HISTORY_ITEMS);
  writeJson(store, STORAGE_KEYS.SESSION_HISTORY, next);
  return next;
}

export function deleteSessionFromHistory(
  sessionId: string,
  storage?: StorageLike,
): GeneratedSession[] {
  const store = resolveStorage(storage);
  const next = loadSessionHistory(store).filter((s) => s.id !== sessionId);
  writeJson(store, STORAGE_KEYS.SESSION_HISTORY, next);
  return next;
}

export function clearSessionHistory(
  storage?: StorageLike,
): GeneratedSession[] {
  const store = resolveStorage(storage);
  writeJson(store, STORAGE_KEYS.SESSION_HISTORY, []);
  return [];
}

// --- Recent Rule IDs (duplicate suppression) ---

export function loadRecentRuleIds(storage?: StorageLike): string[] {
  const ids = readJson<unknown>(
    resolveStorage(storage),
    STORAGE_KEYS.RECENT_RULE_IDS,
    [],
  );
  if (!Array.isArray(ids)) return [];
  return ids.filter((id): id is string => typeof id === 'string');
}

export function recordRecentRuleIds(
  ruleIds: readonly string[],
  storage?: StorageLike,
  maxItems = MAX_RECENT_RULE_IDS,
): string[] {
  const store = resolveStorage(storage);
  const current = loadRecentRuleIds(store);
  const merged: string[] = [];
  for (const id of [...ruleIds, ...current]) {
    if (!merged.includes(id)) {
      merged.push(id);
    }
    if (merged.length >= maxItems) break;
  }
  writeJson(store, STORAGE_KEYS.RECENT_RULE_IDS, merged);
  return merged;
}

// --- Familiar Spots CRUD ---

export function loadFamiliarSpots(storage?: StorageLike): FamiliarSpot[] {
  const raw = readJson<unknown>(
    resolveStorage(storage),
    STORAGE_KEYS.FAMILIAR_SPOTS,
    [],
  );
  if (!Array.isArray(raw)) return [];
  return raw.filter(isValidFamiliarSpot);
}

export function upsertFamiliarSpot(
  spot: FamiliarSpot,
  storage?: StorageLike,
): FamiliarSpot[] {
  if (!isValidFamiliarSpot(spot)) {
    throw new Error('Invalid FamiliarSpot data');
  }
  const store = resolveStorage(storage);
  const current = loadFamiliarSpots(store);
  const idx = current.findIndex((item) => item.id === spot.id);
  const normalized: FamiliarSpot = {
    id: spot.id,
    name: spot.name.trim(),
    lat: Number(spot.lat),
    lng: Number(spot.lng),
    radiusMeters: Math.max(50, Math.round(Number(spot.radiusMeters))),
    createdAt: spot.createdAt ?? new Date().toISOString(),
  };

  const next =
    idx >= 0
      ? current.map((item, i) => (i === idx ? normalized : item))
      : [normalized, ...current];

  writeJson(store, STORAGE_KEYS.FAMILIAR_SPOTS, next);
  return next;
}

export function deleteFamiliarSpot(
  spotId: string,
  storage?: StorageLike,
): FamiliarSpot[] {
  const store = resolveStorage(storage);
  const next = loadFamiliarSpots(store).filter((spot) => spot.id !== spotId);
  writeJson(store, STORAGE_KEYS.FAMILIAR_SPOTS, next);
  return next;
}

// --- Custom Rules CRUD ---

export function loadCustomRules(storage?: StorageLike): RuleDefinition[] {
  const raw = readJson<unknown>(
    resolveStorage(storage),
    STORAGE_KEYS.CUSTOM_RULES,
    [],
  );
  if (!Array.isArray(raw)) return [];
  return raw.filter(isValidRuleDefinition);
}

export function upsertCustomRule(
  rule: RuleDefinition,
  storage?: StorageLike,
): RuleDefinition[] {
  if (!isValidRuleDefinition(rule)) {
    throw new Error('Invalid custom RuleDefinition');
  }
  const store = resolveStorage(storage);
  const current = loadCustomRules(store);
  const idx = current.findIndex((item) => item.id === rule.id);
  const normalized: RuleDefinition = {
    ...rule,
    title: rule.title.trim(),
    hintTitle: rule.hintTitle.trim() || rule.title.trim(),
    description: rule.description.trim() || rule.title.trim(),
    baseBonus: Math.max(0, Math.round(Number(rule.baseBonus))),
    basePenalty: Math.max(0, Math.round(Math.abs(Number(rule.basePenalty)))),
    excludes: Array.isArray(rule.excludes) ? [...rule.excludes] : [],
    tags: Array.from(new Set([...(rule.tags ?? []), 'custom'])),
  };

  const next =
    idx >= 0
      ? current.map((item, i) => (i === idx ? normalized : item))
      : [normalized, ...current];

  writeJson(store, STORAGE_KEYS.CUSTOM_RULES, next);
  return next;
}

export function deleteCustomRule(
  ruleId: string,
  storage?: StorageLike,
): RuleDefinition[] {
  const store = resolveStorage(storage);
  const next = loadCustomRules(store).filter((rule) => rule.id !== ruleId);
  writeJson(store, STORAGE_KEYS.CUSTOM_RULES, next);
  return next;
}

// --- Last Session Config ---

export function saveLastConfig(
  config: SessionConfig,
  storage?: StorageLike,
): void {
  writeJson(resolveStorage(storage), STORAGE_KEYS.LAST_CONFIG, config);
}

export function loadLastConfig(storage?: StorageLike): SessionConfig | null {
  const raw = readJson<unknown>(
    resolveStorage(storage),
    STORAGE_KEYS.LAST_CONFIG,
    null,
  );
  return isValidSessionConfig(raw) ? raw : null;
}

// --- Formatters & Import / Export ---

export function formatDateTimeJa(iso?: string): string {
  if (!iso) return '-';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatWalkMemoText(session: GeneratedSession): string {
  const lines: string[] = [];
  lines.push('【Sanpo Quests 散歩メモ】');
  lines.push(`日時: ${formatDateTimeJa(session.completedAt ?? session.startedAt ?? session.createdAt)}`);
  lines.push(
    `条件: ${DIFFICULTY_LABELS[session.config.difficulty]} / ${REVEAL_MODE_LABELS[session.config.revealMode]} / ${WALK_MODE_LABELS[session.config.walkMode]}`,
  );
  if ((session.totalDistanceMeters ?? 0) > 0) {
    const warpNote =
      (session.warpSegments?.length ?? 0) > 0
        ? `（電車移動区切り ${session.warpSegments.length}回）`
        : '';
    lines.push(`徒歩距離: ${formatDistance(session.totalDistanceMeters)}${warpNote}`);
  }
  lines.push(`最終スコア: ${session.totalScore}pt（基礎点 ${session.baseScore}pt）`);
  if ((session.refillPenaltyTotal ?? 0) < 0) {
    lines.push(`おかわりコスト合計: ${session.refillPenaltyTotal}pt`);
  }
  lines.push('');
  lines.push('■ 縛りルール結果');

  for (const [index, rule] of session.rules.entries()) {
    const state = session.progress[rule.ruleId];
    const summaryText = formatRuleScoreSummary(rule, state);
    const statsParts: string[] = [];
    if (state) {
      if (state.bonusCount > 0) statsParts.push(`達成×${state.bonusCount}`);
      if (state.penaltyCount > 0) statsParts.push(`違反×${state.penaltyCount}`);
      if (rule.evaluator.kind === 'counter') {
        statsParts.push(
          `カウント:${state.counterValue}${rule.evaluator.unitLabel}`,
        );
      }
    }
    const statsSuffix =
      statsParts.length > 0 ? ` [${statsParts.join(' / ')}]` : '';
    lines.push(
      `${index + 1}. ${rule.title} : ${summaryText}${statsSuffix}`,
    );
    if (state?.lastCheckDetail) {
      lines.push(`   └ ${state.lastCheckDetail}`);
    }
  }

  if ((session.retiredRules?.length ?? 0) > 0) {
    lines.push('');
    lines.push('■ 入れ替え済みルール（発生ログ保持）');
    for (const rule of session.retiredRules) {
      const state = session.progress[rule.ruleId];
      const summaryText = formatRuleScoreSummary(rule, state);
      lines.push(`- ${rule.title} : ${summaryText}`);
    }
  }

  if (session.memo.trim()) {
    lines.push('');
    lines.push('■ 散歩メモ');
    lines.push(session.memo.trim());
  }

  return lines.join('\n');
}

export function exportSessionJson(session: GeneratedSession): string {
  const totalScore = calculateTotalScore(
    session.baseScore,
    session.progress,
    session.refillPenaltyTotal ?? 0,
  );
  const normalized: GeneratedSession = {
    ...session,
    schemaVersion: SESSION_SCHEMA_VERSION,
    totalScore,
    handoffHint: buildHandoffHint(session.config, session.rules, totalScore),
  };
  return JSON.stringify(normalized, null, 2);
}

export type ImportSessionResult = MigrateSessionResult;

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidFamiliarSpot(value: unknown): value is FamiliarSpot {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.name === 'string' &&
    value.name.trim().length > 0 &&
    typeof value.lat === 'number' &&
    Number.isFinite(value.lat) &&
    value.lat >= -90 &&
    value.lat <= 90 &&
    typeof value.lng === 'number' &&
    Number.isFinite(value.lng) &&
    value.lng >= -180 &&
    value.lng <= 180 &&
    typeof value.radiusMeters === 'number' &&
    Number.isFinite(value.radiusMeters) &&
    value.radiusMeters > 0
  );
}

function isValidRuleDefinition(value: unknown): value is RuleDefinition {
  if (!isRecord(value)) return false;
  if (typeof value.id !== 'string' || value.id.trim().length === 0) return false;
  if (typeof value.title !== 'string' || value.title.trim().length === 0) {
    return false;
  }
  if (typeof value.hintTitle !== 'string') return false;
  if (typeof value.description !== 'string') return false;
  if (!VALID_CATEGORIES.includes(value.category as RuleCategory)) return false;
  if (
    value.familiarity !== 'unexplored' &&
    value.familiarity !== 'familiar' &&
    value.familiarity !== 'any'
  ) {
    return false;
  }
  if (
    value.scoringType !== 'bonus' &&
    value.scoringType !== 'penalty' &&
    value.scoringType !== 'hybrid'
  ) {
    return false;
  }
  if (typeof value.baseBonus !== 'number' || !Number.isFinite(value.baseBonus)) {
    return false;
  }
  if (
    typeof value.basePenalty !== 'number' ||
    !Number.isFinite(value.basePenalty)
  ) {
    return false;
  }
  if (!VALID_DIFFICULTIES.includes(value.minDifficulty as Difficulty)) {
    return false;
  }
  if (
    !Array.isArray(value.supportedModes) ||
    value.supportedModes.length === 0 ||
    !value.supportedModes.every((m) => VALID_WALK_MODES.includes(m as WalkMode))
  ) {
    return false;
  }
  if (!isRecord(value.evaluator) || typeof value.evaluator.kind !== 'string') {
    return false;
  }
  return true;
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

export function validateSessionObject(value: unknown): ImportSessionResult {
  return migrateSessionObject(value);
}

export function importSessionJson(rawJson: string): ImportSessionResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return {
      ok: false,
      error: 'JSON の構文エラーです。正しい JSON 文字列を確認してください。',
    };
  }
  return validateSessionObject(parsed);
}
