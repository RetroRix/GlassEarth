import { describe, it, expect } from 'vitest';
import { addToWall, wallColumns, wallTotals, WALL_MAX } from './camera-wall';
import type { Look } from './vision/store';
import type { FrameAnalysis } from './vision/analysis';

const cams = (...ids: string[]) => ids.map(id => ({ id }));
const ids = (xs: { id: string }[]) => xs.map(x => x.id);

describe('the camera wall', () => {
  it('adds cameras at its end, once each, and leaves one already open where it is', () => {
    const r = addToWall(cams('a', 'b'), cams('c', 'a', 'c'));
    expect(ids(r.wall)).toEqual(['a', 'b', 'c']);
    expect(ids(r.added)).toEqual(['c']);
    expect(ids(r.open)).toEqual(['a']);
    expect(r.refused).toEqual([]);
  });

  it('holds eight at most, refusing a ninth from a click', () => {
    const full = cams('1', '2', '3', '4', '5', '6', '7', '8');
    const r = addToWall(full, cams('9'));
    expect(ids(r.wall)).toEqual(ids(full));
    expect(ids(r.refused)).toEqual(['9']);
    expect(WALL_MAX).toBe(8);
  });

  it('makes room for OI by closing the longest-open cameras it did not ask for', () => {
    const full = cams('1', '2', '3', '4', '5', '6', '7', '8');
    const r = addToWall(full, cams('2', 'x', 'y'), true);
    // 1 and 3 go (2 was asked for again, so it stays); x and y join at the end.
    expect(ids(r.wall)).toEqual(['2', '4', '5', '6', '7', '8', 'x', 'y']);
    expect(ids(r.added)).toEqual(['x', 'y']);
    expect(ids(r.open)).toEqual(['2']);
  });

  it('sits its tiles in up to four columns', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(wallColumns)).toEqual([1, 2, 2, 2, 3, 3, 4, 4]);
  });
});

describe('what the wall adds up to', () => {
  const frame = (counts: FrameAnalysis['counts'], colours: FrameAnalysis['colours'] = null): FrameAnalysis =>
    ({ at: '2026-11-28T10:00:00.000Z', width: 640, height: 360, detections: [], counts, colours, light: 'bright', motion: null, passes: 1, ms: 50 });
  const done = (a: FrameAnalysis, extra: Partial<Look> = {}): Look => ({ status: 'done', mode: 'frame', by: 'you', analysis: a, ...extra });

  it('sums what is in view on every analysed camera, and names the busiest', () => {
    const t = wallTotals([
      done(frame({ car: 3, person: 2 }, { white: 2, red: 1 })),
      null,
      done(frame({ car: 9, truck: 2, bus: 1, person: 1 }, { white: 4 })),
      { status: 'working', mode: 'frame', by: 'oi' },
    ]);
    expect(t).toMatchObject({ analysed: 2, cameras: 4, working: 1, vehicles: 15, people: 3, busiest: { index: 2, vehicles: 12 } });
    expect(t.kinds).toEqual({ car: 12, person: 3, truck: 2, bus: 1 });
    expect(t.colours).toEqual({ white: 6, red: 1 });
  });

  it('counts a watch in progress as working, and still sums its latest frame', () => {
    const watching: Look = done(frame({ car: 2 }), {
      status: 'working', mode: 'watch', watch: { seconds: 30, elapsed: 12 },
    });
    const t = wallTotals([watching, done(frame({ car: 4 }))]);
    expect(t.working).toBe(1);
    expect(t.analysed).toBe(2);
    expect(t.vehicles).toBe(6);
  });
});
