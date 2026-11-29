import { describe, expect, it } from 'vitest';
import rulesJson from '../src/data/rules.json';
import { createGeneratedSession } from '../src/domain/generator.ts';
import type {
  QuestEventLog,
  RuleDefinition,
  TrackPoint,
  WarpSegment,
} from '../src/domain/types.ts';
import {
  buildEventPinsGeoJson,
  buildTrackSegmentsGeoJson,
  buildWarpSegmentsGeoJson,
} from '../src/map/mapView.ts';
import { formatHudScoreDisplay } from '../src/ui/mapTabView.ts';

const ALL_RULES = rulesJson as RuleDefinition[];

describe('map GeoJSON builders', () => {
  it('splits track points into distinct LineString features per segmentIndex', () => {
    const track: TrackPoint[] = [
      { lat: 35.68, lng: 139.76, timestamp: '2026-11-29T01:00:00Z', segmentIndex: 0 },
      { lat: 35.681, lng: 139.761, timestamp: '2026-11-29T01:05:00Z', segmentIndex: 0 },
      { lat: 35.69, lng: 139.7, timestamp: '2026-11-29T01:20:00Z', segmentIndex: 1 },
      { lat: 35.691, lng: 139.701, timestamp: '2026-11-29T01:25:00Z', segmentIndex: 1 },
      { lat: 35.7, lng: 139.71, timestamp: '2026-11-29T01:40:00Z', segmentIndex: 2 }, // single point -> omitted from LineString
    ];

    const fc = buildTrackSegmentsGeoJson(track);
    expect(fc.features).toHaveLength(2);
    expect(fc.features[0].properties?.segmentIndex).toBe(0);
    expect(fc.features[1].properties?.segmentIndex).toBe(1);
  });

  it('builds dashed connector features only for warp segments with both endpoints', () => {
    const warps: WarpSegment[] = [
      {
        id: 'w-1',
        timestamp: '2026-11-29T01:10:00Z',
        fromSegmentIndex: 0,
        toSegmentIndex: 1,
        label: '東京→新宿',
        fromPoint: { lat: 35.681, lng: 139.767 },
        toPoint: { lat: 35.689, lng: 139.7 },
        source: 'user',
      },
      {
        id: 'w-pending',
        timestamp: '2026-11-29T01:30:00Z',
        fromSegmentIndex: 1,
        toSegmentIndex: 2,
        fromPoint: { lat: 35.691, lng: 139.701 },
        source: 'user',
      },
    ];

    const fc = buildWarpSegmentsGeoJson(warps);
    expect(fc.features).toHaveLength(1);
    expect(fc.features[0].properties?.label).toBe('東京→新宿');
  });

  it('builds GeoJSON event pins only for geo-tagged events and marks selected event', () => {
    const events: QuestEventLog[] = [
      {
        id: 'ev-1',
        kind: 'bonus',
        timestamp: '2026-11-29T01:10:00Z',
        ruleTitle: 'パン屋に立ち寄る',
        scoreDelta: 25,
        detail: '達成 (+25pt)',
        point: { lat: 35.681, lng: 139.767 },
      },
      {
        id: 'ev-2',
        kind: 'memo',
        timestamp: '2026-11-29T01:15:00Z',
        scoreDelta: 0,
        detail: '座標なしメモ',
      },
    ];

    const fc = buildEventPinsGeoJson(events, 'ev-1');
    expect(fc.features).toHaveLength(1);
    expect(fc.features[0].properties?.id).toBe('ev-1');
    expect(fc.features[0].properties?.selected).toBe(1);
  });
});

describe('map HUD score display by revealMode', () => {
  it('hides score in blind_secret mode and displays score in open / blind_hint mode', () => {
    expect(formatHudScoreDisplay(null)).toBe('--');

    const baseCfg = {
      ruleCount: 1 as const,
      difficulty: 'standard' as const,
      walkMode: 'solo' as const,
      excludedCategories: [],
    };
    const openSession = createGeneratedSession(ALL_RULES, {
      config: { ...baseCfg, revealMode: 'open' },
      rng: () => 0.1,
    });
    const hintSession = createGeneratedSession(ALL_RULES, {
      config: { ...baseCfg, revealMode: 'blind_hint' },
      rng: () => 0.1,
    });
    const secretSession = createGeneratedSession(ALL_RULES, {
      config: { ...baseCfg, revealMode: 'blind_secret' },
      rng: () => 0.1,
    });

    expect(formatHudScoreDisplay(openSession)).toBe('100pt');
    expect(formatHudScoreDisplay(hintSession)).toBe('100pt');
    expect(formatHudScoreDisplay(secretSession)).toBe('終了時に開示');
  });
});
