import { describe, expect, it } from 'vitest';
import {
  AR_MAX_LABELS,
  AR_RECKON_CAP_MS,
  aircraftSkyPosition,
  deadReckonFlight,
  deadReckonFlights,
  projectAircraft,
  rotateBasisToHeading,
  viewBasisFromOrientation,
  type ViewBasis,
} from './ar-sky';
import { destination } from './geo';

// El Paso, Glass Earth's home base.
const EL_PASO = { lat: 31.7619, lng: -106.485, altMeters: 0 };

describe('aircraftSkyPosition', () => {
  it('places an aircraft due north at bearing 0 with elevation from its altitude', () => {
    // ~11.1 km north (0.1° of latitude), 3,000 m up, observer at 0 m.
    const pos = aircraftSkyPosition(EL_PASO, { lat: 31.8619, lng: -106.485, alt: 3000 });
    expect(pos).not.toBeNull();
    expect(pos!.bearingDeg).toBeCloseTo(0, 1);
    expect(pos!.distanceKm).toBeCloseTo(11.12, 1);
    // atan((3000 − ~10 m curvature drop) / 11120) ≈ 15.1°
    expect(pos!.elevationDeg).toBeGreaterThan(14.5);
    expect(pos!.elevationDeg).toBeLessThan(15.6);
  });

  it('accounts for the observer elevation', () => {
    const low = aircraftSkyPosition(EL_PASO, { lat: 31.8619, lng: -106.485, alt: 3000 });
    const high = aircraftSkyPosition(
      { ...EL_PASO, altMeters: 1140 },
      { lat: 31.8619, lng: -106.485, alt: 3000 },
    );
    expect(high!.elevationDeg).toBeLessThan(low!.elevationDeg);
  });

  it('refuses rows it cannot place honestly', () => {
    expect(aircraftSkyPosition(EL_PASO, { lat: 31.8, lng: -106.4, alt: null })).toBeNull();
    expect(aircraftSkyPosition(EL_PASO, { lat: null, lng: -106.4, alt: 3000 })).toBeNull();
    expect(aircraftSkyPosition(EL_PASO, { lat: 31.8, lng: -106.4 })).toBeNull();
  });
});

describe('viewBasisFromOrientation', () => {
  it('phone flat on a table, screen up: the rear camera points at the ground', () => {
    const basis = viewBasisFromOrientation(0, 0, 0, 0);
    expect(basis).not.toBeNull();
    expect(basis!.pitchDeg).toBeCloseTo(-90, 1);
  });

  it('phone upright in portrait facing north: level, heading 0, right is east', () => {
    const basis = viewBasisFromOrientation(0, 90, 0, 0);
    expect(basis).not.toBeNull();
    expect(basis!.headingDeg).toBeCloseTo(0, 1);
    expect(basis!.pitchDeg).toBeCloseTo(0, 1);
    expect(basis!.right[0]).toBeCloseTo(1, 5); // east
    expect(basis!.up[2]).toBeCloseTo(1, 5); // up
  });

  it('leaning back of upright points the camera down; tilting past it points up', () => {
    // beta 90 is upright and level. Below 90 the phone is still leaning
    // back toward flat (camera nose-down); past 90 the top tips toward
    // the holder and the rear camera climbs.
    expect(viewBasisFromOrientation(0, 60, 0, 0)!.pitchDeg).toBeCloseTo(-30, 1);
    expect(viewBasisFromOrientation(0, 120, 0, 0)!.pitchDeg).toBeCloseTo(30, 1);
  });

  it('returns null on missing angles rather than guessing', () => {
    expect(viewBasisFromOrientation(null, 90, 0, 0)).toBeNull();
    expect(viewBasisFromOrientation(0, null, 0, 0)).toBeNull();
    expect(viewBasisFromOrientation(0, 90, null, 0)).toBeNull();
  });
});

describe('rotateBasisToHeading', () => {
  it('swings a north-facing basis to east when the compass says 90', () => {
    const north = viewBasisFromOrientation(0, 90, 0, 0)!;
    const east = rotateBasisToHeading(north, 90);
    expect(east.headingDeg).toBeCloseTo(90, 5);
    expect(east.forward[0]).toBeCloseTo(1, 5); // east
    expect(east.forward[1]).toBeCloseTo(0, 5);
    expect(east.pitchDeg).toBeCloseTo(north.pitchDeg, 5);
  });
});

// A level camera facing north, built by hand so the projection tests do
// not depend on the Euler conventions above.
const NORTH_BASIS: ViewBasis = {
  forward: [0, 1, 0],
  right: [1, 0, 0],
  up: [0, 0, 1],
  headingDeg: 0,
  pitchDeg: 0,
};

describe('projectAircraft', () => {
  it('centres an aircraft dead ahead at the camera pitch', () => {
    const { labels, inRange } = projectAircraft(
      EL_PASO,
      [{ callsign: 'TEST1', lat: 31.8619, lng: -106.485, alt: 0 }],
      NORTH_BASIS,
      1,
    );
    expect(inRange).toBe(1);
    expect(labels).toHaveLength(1);
    expect(labels[0].x).toBeCloseTo(0.5, 2);
    expect(labels[0].y).toBeCloseTo(0.5, 2);
  });

  it('excludes aircraft behind the camera, grounded, too far, and altitudeless', () => {
    const flights = [
      { callsign: 'SOUTH', lat: 31.6619, lng: -106.485, alt: 3000 }, // behind a north-facing camera
      { callsign: 'GROUND', lat: 31.8619, lng: -106.485, alt: 0, grounded: true },
      { callsign: 'FAR', lat: 32.7619, lng: -106.485, alt: 10000 }, // ~111 km
      { callsign: 'NOALT', lat: 31.8619, lng: -106.485, alt: null },
    ];
    const { labels, inRange } = projectAircraft(EL_PASO, flights, NORTH_BASIS, 1);
    expect(labels).toHaveLength(0);
    // The southern aircraft is in range and in the sky — it is only the
    // viewport cut (it sits behind a north-facing camera) that drops it.
    expect(inRange).toBe(1);
  });

  it('reaches out to the full 100 km range', () => {
    // ~83 km north (0.75° of latitude) at cruising altitude — outside
    // the old 60 km ring, inside the current one. The ~111 km aircraft
    // in the exclusion test above stays out.
    const { labels, inRange } = projectAircraft(
      EL_PASO,
      [{ callsign: 'EDGE', lat: 31.7619 + 0.75, lng: -106.485, alt: 10000 }],
      NORTH_BASIS,
      1,
    );
    expect(inRange).toBe(1);
    expect(labels).toHaveLength(1);
    expect(labels[0].distanceKm).toBeGreaterThan(80);
    expect(labels[0].distanceKm).toBeLessThan(86);
  });

  it('caps the labels at the nearest AR_MAX_LABELS', () => {
    const flights = Array.from({ length: AR_MAX_LABELS + 10 }, (_, i) => ({
      callsign: `CAP${i}`,
      lat: 31.7619 + 0.008 * (i + 1), // marching north, ~0.9 km apart, all inside the 100 km range
      lng: -106.485,
      alt: 300, // low enough that even the nearest stays inside the frame's elevation window
    }));
    const { labels, inRange } = projectAircraft(EL_PASO, flights, NORTH_BASIS, 1);
    expect(inRange).toBe(AR_MAX_LABELS + 10);
    expect(labels).toHaveLength(AR_MAX_LABELS);
    expect(labels[0].flight.callsign).toBe('CAP0'); // nearest first
  });
});

describe('deadReckonFlight', () => {
  const T0 = 1_700_000_000_000;
  const east = {
    callsign: 'DR1', lat: 31.8619, lng: -106.485, alt: 3000, heading: 90, speed_knots: 360,
  };

  it('advances along the reported track at the reported speed, altitude held', () => {
    // 360 kt for 30 s = 5.556 km due east.
    const moved = deadReckonFlight(east, T0, T0 + 30_000);
    expect(moved).not.toBe(east);
    const [expLng, expLat] = destination([east.lng, east.lat], 90, (360 * 1.852 * 30) / 3600);
    expect(moved.lat as number).toBeCloseTo(expLat, 6);
    expect(moved.lng as number).toBeCloseTo(expLng, 6);
    expect(moved.alt).toBe(3000); // held — the feed carries no vertical speed
  });

  it('holds at the cap instead of flying on stale data', () => {
    const atCap = deadReckonFlight(east, T0, T0 + AR_RECKON_CAP_MS);
    const wayPast = deadReckonFlight(east, T0, T0 + 10 * 60_000);
    expect(wayPast.lat as number).toBeCloseTo(atCap.lat as number, 9);
    expect(wayPast.lng as number).toBeCloseTo(atCap.lng as number, 9);
  });

  it('does not move before the fix lands', () => {
    expect(deadReckonFlight(east, T0, T0 - 5_000)).toBe(east);
    expect(deadReckonFlight(east, T0, T0)).toBe(east);
  });

  it('holds position without a track or a speed — motion is never invented', () => {
    expect(deadReckonFlight({ ...east, heading: null }, T0, T0 + 30_000).lat).toBe(east.lat);
    expect(deadReckonFlight({ ...east, speed_knots: null }, T0, T0 + 30_000).lng).toBe(east.lng);
    expect(deadReckonFlight({ ...east, speed_knots: 0 }, T0, T0 + 30_000).lng).toBe(east.lng);
    expect(deadReckonFlight({ ...east, grounded: true }, T0, T0 + 30_000).lng).toBe(east.lng);
  });

  it('reckons a whole batch off the one fix timestamp', () => {
    const rows = deadReckonFlights(
      [east, { ...east, callsign: 'DR2', heading: null }],
      T0,
      T0 + 30_000,
    );
    expect(rows[0].lng as number).toBeGreaterThan(east.lng);
    expect(rows[1].lng).toBe(east.lng);
    // No fix clock yet — the batch passes through untouched.
    expect(deadReckonFlights([east], 0, T0 + 30_000)[0]).toBe(east);
  });
});
