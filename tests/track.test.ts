import { describe, expect, it } from 'vitest';
import rulesJson from '../src/data/rules.json';
import { createGeneratedSession } from '../src/domain/generator.ts';
import {
  appendTrackPointToSession,
  calculateTrackDistanceMeters,
  detectPotentialWarp,
  formatDistance,
  recordMemoEventInSession,
  recordRuleEventInSession,
  splitTrackAtPoint,
  startTransitWarpSegment,
} from '../src/domain/track.ts';
import type { GeneratedSession, RuleDefinition } from '../src/domain/types.ts';

const ALL_RULES = rulesJson as RuleDefinition[];

function makeSession(): GeneratedSession {
  const bakery = ALL_RULES.find((r) => r.id === 'waypoint-bakery-stop')!;
  const session = createGeneratedSession([bakery], {
    id: 'track-test-session',
    config: {
      ruleCount: 1,
      difficulty: 'standard',
      revealMode: 'open',
      walkMode: 'solo',
      excludedCategories: [],
    },
    nowIso: '2026-11-29T01:00:00.000Z',
  });
  return { ...session, status: 'active', startedAt: '2026-11-29T01:00:00.000Z' };
}

describe('Haversine track distance & formatting', () => {
  it('formats meters and kilometers cleanly', () => {
    expect(formatDistance(0)).toBe('0 m');
    expect(formatDistance(428.6)).toBe('429 m');
    expect(formatDistance(1000)).toBe('1.00 km');
    expect(formatDistance(3456)).toBe('3.46 km');
  });

  it('accumulates walking distance within segments and excludes transit-warp jumps', () => {
    let session = makeSession();

    // Segment 0: Walk ~220m north from Tokyo Station
    session = appendTrackPointToSession(
      session,
      { lat: 35.681236, lng: 139.767125 },
      { timestamp: '2026-11-29T01:00:00.000Z', source: 'manual' },
    ).session;
    session = appendTrackPointToSession(
      session,
      { lat: 35.683236, lng: 139.767125 },
      { timestamp: '2026-11-29T01:03:00.000Z', source: 'manual' },
    ).session;

    const seg0Dist = session.totalDistanceMeters;
    expect(seg0Dist).toBeGreaterThan(200);
    expect(seg0Dist).toBeLessThan(250);

    // User marks transit warp ("東京→新宿 中央線")
    session = startTransitWarpSegment(session, {
      label: '東京→新宿 中央線',
      timestamp: '2026-11-29T01:05:00.000Z',
    });
    expect(session.warpSegments).toHaveLength(1);
    expect(session.warpSegments[0].toSegmentIndex).toBe(1);

    // Segment 1: Arrive at Shinjuku (~6.5km away) -> should NOT be added to walking distance!
    const arriveRes = appendTrackPointToSession(
      session,
      { lat: 35.6896, lng: 139.7005 },
      { timestamp: '2026-11-29T01:20:00.000Z', source: 'manual' },
    );
    expect(arriveRes.warpSuggestion).toBeUndefined(); // Already split by user!
    session = arriveRes.session;
    expect(session.totalDistanceMeters).toBe(seg0Dist);
    expect(session.warpSegments[0].toPoint).toEqual({
      lat: 35.6896,
      lng: 139.7005,
    });

    // Walk ~220m in Shinjuku -> adds to walking distance
    session = appendTrackPointToSession(
      session,
      { lat: 35.6916, lng: 139.7005 },
      { timestamp: '2026-11-29T01:23:00.000Z', source: 'manual' },
    ).session;
    expect(session.totalDistanceMeters).toBeGreaterThan(400);
    expect(session.totalDistanceMeters).toBeLessThan(500);
    expect(calculateTrackDistanceMeters(session.track)).toBe(
      session.totalDistanceMeters,
    );
  });

  it('thins noisy or overly close auto-sampled GPS points', () => {
    let session = makeSession();
    session = appendTrackPointToSession(
      session,
      { lat: 35.681236, lng: 139.767125 },
      { timestamp: '2026-11-29T01:00:00.000Z', source: 'auto', accuracyMeters: 12 },
    ).session;

    // Low accuracy (>80m) is skipped
    const lowAcc = appendTrackPointToSession(
      session,
      { lat: 35.682, lng: 139.767125 },
      { timestamp: '2026-11-29T01:01:00.000Z', source: 'auto', accuracyMeters: 150 },
    );
    expect(lowAcc.added).toBe(false);
    expect(lowAcc.skippedReason).toBe('low_accuracy');

    // Too soon (<20s) for auto sampling is skipped
    const tooSoon = appendTrackPointToSession(
      session,
      { lat: 35.682, lng: 139.767125 },
      { timestamp: '2026-11-29T01:00:05.000Z', source: 'auto', accuracyMeters: 15 },
    );
    expect(tooSoon.added).toBe(false);
    expect(tooSoon.skippedReason).toBe('too_soon');

    // Too close (<35m) for auto sampling is skipped
    const tooClose = appendTrackPointToSession(
      session,
      { lat: 35.681336, lng: 139.767125 }, // ~11m
      { timestamp: '2026-11-29T01:00:40.000Z', source: 'auto', accuracyMeters: 15 },
    );
    expect(tooClose.added).toBe(false);
    expect(tooClose.skippedReason).toBe('too_close');
  });
});

describe('prompted transit-warp detection & retroactive split', () => {
  it('proposes a warp without deleting points, and recalculates distance when user confirms split', () => {
    let session = makeSession();
    const tokyo = { lat: 35.681236, lng: 139.767125 };
    const shibuya = { lat: 35.658034, lng: 139.701636 };

    session = appendTrackPointToSession(session, tokyo, {
      timestamp: '2026-11-29T01:00:00.000Z',
    }).session;

    const detected = detectPotentialWarp(
      session.track[0],
      shibuya,
      '2026-11-29T01:15:00.000Z',
    );
    expect(detected.suspected).toBe(true);
    expect(detected.distanceMeters).toBeGreaterThan(6000);

    // Appending keeps both points intact (no silent deletion) and emits warpSuggestion
    const jumpRes = appendTrackPointToSession(session, shibuya, {
      timestamp: '2026-11-29T01:15:00.000Z',
    });
    expect(jumpRes.added).toBe(true);
    expect(jumpRes.warpSuggestion).toBeDefined();
    expect(jumpRes.session.track).toHaveLength(2);
    expect(jumpRes.session.totalDistanceMeters).toBeGreaterThan(6000);

    // User confirms splitting at suggested pointIndex
    const split = splitTrackAtPoint(
      jumpRes.session,
      jumpRes.warpSuggestion!.pointIndex,
      { label: '山手線', source: 'prompted' },
    );
    expect(split.track).toHaveLength(2);
    expect(split.track[0].segmentIndex).toBe(0);
    expect(split.track[1].segmentIndex).toBe(1);
    expect(split.totalDistanceMeters).toBe(0);
    expect(split.warpSegments).toHaveLength(1);
    expect(split.warpSegments[0].source).toBe('prompted');
    expect(split.eventLogs.some((e) => e.kind === 'warp')).toBe(true);
  });
});

describe('QuestEventLog coordinate linking & undo sync', () => {
  it('links rule events and memo pins with coordinates and removes log on UNDO_LAST', () => {
    let session = makeSession();
    const ruleId = session.rules[0].ruleId;
    const pt = { lat: 35.6812, lng: 139.7671 };

    session = recordRuleEventInSession(session, ruleId, {
      type: 'MARK_BONUS',
      timestamp: '2026-11-29T01:10:00.000Z',
      point: pt,
    });
    expect(session.eventLogs).toHaveLength(1);
    expect(session.eventLogs[0].kind).toBe('bonus');
    expect(session.eventLogs[0].point).toEqual(pt);
    expect(session.track).toHaveLength(1);

    session = recordMemoEventInSession(session, 'クロワッサンが絶品', {
      timestamp: '2026-11-29T01:12:00.000Z',
      point: { lat: 35.682, lng: 139.7675 },
    });
    expect(session.eventLogs).toHaveLength(2);
    expect(session.eventLogs[1].kind).toBe('memo');
    expect(session.eventLogs[1].point).toEqual({ lat: 35.682, lng: 139.7675 });

    // Undo rule event removes the bonus log while keeping the memo log
    session = recordRuleEventInSession(session, ruleId, { type: 'UNDO_LAST' });
    expect(session.eventLogs).toHaveLength(1);
    expect(session.eventLogs[0].kind).toBe('memo');
    expect(session.totalScore).toBe(100);
  });
});
