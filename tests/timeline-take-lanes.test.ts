/**
 * W3b take-lane clarity (record ux 2): comping sub-lane geometry. The zone
 * sits at the BOTTOM of the owning lane, height-locked (the lane NEVER
 * grows — TRACK_HEIGHT stays the one lane unit); rows compress as the pool
 * grows; the clip body compresses by the same zone height so rows can never
 * overlap clip drawing. Hit zones: any row point = promote (whole-take
 * switch, v1), the first takeLaneDeleteW px from the take's region start = ×.
 */
import { describe, expect, it } from 'vitest';
import {
  RULER_H,
  TAKE_LANE_MAX_H,
  TAKE_LANE_ROW_H,
  TRACK_HEIGHT,
  takeLaneDeleteW,
  takeLaneHitAt,
  takeLaneRowH,
  takeLaneZoneH,
  takeLaneZoneRect,
} from '../src/canvas/timeline.js';

describe('takeLaneZoneH — height-lock + compression', () => {
  it('no takes → no zone', () => {
    expect(takeLaneZoneH(0)).toBe(0);
  });

  it('one row each up to the lock, then the zone clamps at TAKE_LANE_MAX_H', () => {
    expect(takeLaneZoneH(1)).toBe(TAKE_LANE_ROW_H);
    expect(takeLaneZoneH(2)).toBe(2 * TAKE_LANE_ROW_H);
    expect(takeLaneZoneH(3)).toBe(TAKE_LANE_MAX_H);
    expect(takeLaneZoneH(5)).toBe(TAKE_LANE_MAX_H);
    expect(takeLaneZoneH(50)).toBe(TAKE_LANE_MAX_H);
  });

  it('rows compress so the pool always fits the locked zone', () => {
    for (let n = 1; n <= 12; n++) {
      expect(takeLaneRowH(n) * n).toBeLessThanOrEqual(takeLaneZoneH(n) + 1e-9);
      expect(takeLaneZoneH(n)).toBeLessThanOrEqual(TAKE_LANE_MAX_H);
    }
    expect(takeLaneRowH(3)).toBe(16); // 48 / 3 — compressed below the 18px rest
    expect(takeLaneRowH(1)).toBe(TAKE_LANE_ROW_H);
  });

  it('the clip body floor survives the biggest zone (no overlap, no growth)', () => {
    const bodyH = TRACK_HEIGHT - 12 - takeLaneZoneH(50);
    expect(bodyH).toBeGreaterThanOrEqual(20);
    expect(TRACK_HEIGHT).toBe(96); // the lane unit never moves
  });
});

describe('takeLaneZoneRect — the zone lives at the lane bottom', () => {
  it('anchors at lane bottom - 6 and matches the zone height', () => {
    const zone = takeLaneZoneRect(0, 2);
    expect(zone).not.toBeNull();
    expect(zone!.h).toBe(36);
    expect(zone!.y).toBe(RULER_H + TRACK_HEIGHT - 6 - 36);
    expect(zone!.y + zone!.h).toBe(RULER_H + TRACK_HEIGHT - 6);
  });

  it('offsets by lane index (every consumer keeps the RULER_H offset law)', () => {
    const zone = takeLaneZoneRect(1, 1);
    expect(zone!.y).toBe(RULER_H + TRACK_HEIGHT + TRACK_HEIGHT - 6 - TAKE_LANE_ROW_H);
  });

  it('closed or empty pool → null', () => {
    expect(takeLaneZoneRect(0, 0)).toBeNull();
  });
});

describe('takeLaneHitAt — promote anywhere, × at the region start', () => {
  const lane = 0;
  const count = 2;
  const startsX = [100, 200];
  const zoneY = RULER_H + TRACK_HEIGHT - 6 - 36; // 90
  const rowH = TAKE_LANE_ROW_H; // 18 — uncompressed at 2 takes

  it('a click anywhere on a row promotes that take', () => {
    expect(takeLaneHitAt(50, zoneY + 5, lane, count, startsX)).toEqual({ index: 0, kind: 'promote' });
    expect(takeLaneHitAt(300, zoneY + rowH + 5, lane, count, startsX)).toEqual({ index: 1, kind: 'promote' });
  });

  it('the × zone is the first takeLaneDeleteW px from the take region start', () => {
    expect(takeLaneHitAt(100, zoneY + 5, lane, count, startsX)).toEqual({ index: 0, kind: 'delete' });
    expect(takeLaneHitAt(100 + takeLaneDeleteW - 1, zoneY + 5, lane, count, startsX)).toEqual({
      index: 0,
      kind: 'delete',
    });
    expect(takeLaneHitAt(100 + takeLaneDeleteW, zoneY + 5, lane, count, startsX)).toEqual({
      index: 0,
      kind: 'promote',
    });
    expect(takeLaneHitAt(200, zoneY + rowH + 5, lane, count, startsX)).toEqual({ index: 1, kind: 'delete' });
  });

  it('misses the zone → null (above, below, between rows is impossible)', () => {
    expect(takeLaneHitAt(50, zoneY - 1, lane, count, startsX)).toBeNull();
    expect(takeLaneHitAt(50, zoneY + 36, lane, count, startsX)).toBeNull();
    expect(takeLaneHitAt(50, RULER_H - 5, lane, count, startsX)).toBeNull(); // ruler strip
  });

  it('rows clamp inside the zone and compress with pool size', () => {
    const hit = takeLaneHitAt(50, zoneY + 35.9, lane, 3, [100, 150, 200]);
    expect(hit!.index).toBe(2); // bottom of the compressed 3-row zone
    expect(hit!.kind).toBe('promote');
  });

  it('a take whose region start is off-screen still promotes (never deletes)', () => {
    const y1 = RULER_H + TRACK_HEIGHT - 6 - TAKE_LANE_ROW_H; // single-row zone y
    expect(takeLaneHitAt(500, y1 + 5, lane, 1, [-40])).toEqual({ index: 0, kind: 'promote' });
  });

  it('missing startsX entries default to promote-only', () => {
    expect(takeLaneHitAt(50, zoneY + 5, lane, 2, [])).toEqual({ index: 0, kind: 'promote' });
  });
});
