import { bearing, destination, haversine } from './geo';

/**
 * Glass Earth — AR SKY geometry.
 *
 * The maths behind the Plane Finder-style augmented-reality view: where
 * each aircraft in the live flight feed sits in the sky of the person
 * holding the phone, and where on the screen it belongs.
 *
 * Three honest pieces, no invented data anywhere:
 *
 *   - Bearing is the great-circle initial bearing (lib/geo, the same one
 *     the rest of the app uses) and distance the haversine.
 *   - Elevation is the angle above the observer's horizon from the
 *     altitude difference over the ground distance, with the Earth's
 *     curvature drop taken out — at the 100 km edge of the view that drop
 *     is ~785 m, enough to bury a low aircraft if ignored. An aircraft
 *     whose altitude the feed never reported cannot be placed vertically
 *     at all, so it is skipped, never guessed at.
 *   - The camera basis comes from the device-orientation Euler angles
 *     (alpha/beta/gamma, composed in the W3C order Z-X'-Y'') turned into
 *     a quaternion, so portrait and landscape both resolve to a real
 *     forward/right/up triple in the east-north-up frame. Screen
 *     orientation is folded into the up vector; phone compasses drift,
 *     and that drift — not this maths — is the accuracy limit.
 */

/** How far out AR Sky looks, km. Beyond this the labels are specks. */
export const AR_RANGE_KM = 100;
/** Most labels rendered at once — the nearest aircraft win. */
export const AR_MAX_LABELS = 40;
/** Assumed vertical field of view of a phone's main camera, degrees.
    The horizontal FOV is derived from the screen aspect at projection
    time. One constant, here, so the assumption is easy to tune. */
export const AR_VFOV_DEG = 60;
/** Aircraft this far below the computed horizon still render: the
    observer's own elevation is often unreported (assumed 0), and a
    plane a degree under the *computed* horizon can be plainly visible. */
export const AR_MIN_ELEVATION_DEG = -2;
/** Labels this far outside the frame still render, so aircraft slide
    in at the edges instead of popping. */
export const AR_EDGE_MARGIN_DEG = 12;

const EARTH_RADIUS_KM = 6371;

export interface ArObserver {
  lat: number;
  lng: number;
  /** Metres above sea level, when the device reports it; 0 otherwise. */
  altMeters: number;
}

/** The subset of a flight-feed row AR Sky reads. Mirrors the shape
    src/app/api/flights classifies: alt in metres (null when the feed
    never reported one), speed in knots, heading in degrees. */
export interface ArFlightRow {
  callsign?: string;
  icao24?: string;
  registration?: string;
  model?: string;
  lat?: unknown;
  lng?: unknown;
  alt?: number | null;
  heading?: number | null;
  speed_knots?: number | null;
  squawk?: string;
  grounded?: boolean;
}

export interface AircraftSkyPosition {
  distanceKm: number;
  /** Degrees clockwise from north, 0–360. */
  bearingDeg: number;
  /** Degrees above the observer's horizon; negative is below it. */
  elevationDeg: number;
}

/** Where one aircraft sits relative to the observer. Null when the row
    cannot be placed honestly (no position, or no reported altitude). */
export function aircraftSkyPosition(
  observer: ArObserver,
  flight: ArFlightRow,
): AircraftSkyPosition | null {
  if (typeof flight?.lat !== 'number' || typeof flight?.lng !== 'number') return null;
  if (!Number.isFinite(flight.lat) || !Number.isFinite(flight.lng)) return null;
  if (typeof flight.alt !== 'number' || !Number.isFinite(flight.alt)) return null;
  const distanceKm = haversine([observer.lng, observer.lat], [flight.lng, flight.lat]);
  const bearingDeg = bearing([observer.lng, observer.lat], [flight.lng, flight.lat]);
  // Altitude difference over ground distance, minus the curvature drop:
  // the surface falls away under the aircraft by d²/2R.
  const dropKm = (distanceKm * distanceKm) / (2 * EARTH_RADIUS_KM);
  const altDiffKm = flight.alt / 1000 - observer.altMeters / 1000 - dropKm;
  const elevationDeg = (Math.atan2(altDiffKm, Math.max(distanceKm, 0.001)) * 180) / Math.PI;
  return { distanceKm, bearingDeg, elevationDeg };
}

/* ── Dead reckoning between feed fixes ─────────────────────────────────
   The view refetches the feed on a 30 s cadence, so a label pinned to
   the last fix would sit frozen for half a minute, then jump. Between
   fixes each aircraft is advanced along its own reported track at its
   own reported ground speed — the same dead reckoning lib/cockpit
   bridges feed gaps with on the map, and the same conventions: elapsed
   time clamped to a cap, altitude held (the feed carries no vertical
   speed), and an aircraft with no reported track or speed — or one on
   the ground — holds its fix. Motion is never invented. Past the cap
   the reckoning holds at the cap point instead of flying a ghost
   onward; the next payload snaps to the truth. */

/** How far past its fix a reckoning is trusted: one 30 s feed interval
    plus grace for a late refresh. (The cockpit's cap is longer — its
    cadence between fixes is minutes, not a fixed 30 s.) */
export const AR_RECKON_CAP_MS = 45_000;

const KNOT_TO_KM_H = 1.852;

/**
 * One feed row advanced to `nowMs`, from the batch fix taken in at
 * `fixAtMs` (one client timestamp for the whole payload — the feed rows
 * carry no per-aircraft clock). Returns the row itself when it cannot
 * or should not move; otherwise a copy carrying the reckoned position.
 * Altitude, heading and speed pass through untouched.
 */
export function deadReckonFlight(
  flight: ArFlightRow,
  fixAtMs: number,
  nowMs: number,
  capMs: number = AR_RECKON_CAP_MS,
): ArFlightRow {
  if (!flight || flight.grounded) return flight;
  if (typeof flight.lat !== 'number' || typeof flight.lng !== 'number') return flight;
  if (!Number.isFinite(flight.lat) || !Number.isFinite(flight.lng)) return flight;
  const heading = flight.heading;
  const speed = flight.speed_knots;
  if (typeof heading !== 'number' || !Number.isFinite(heading)) return flight;
  if (typeof speed !== 'number' || !Number.isFinite(speed) || speed <= 0) return flight;
  const elapsed = Math.min(Math.max(nowMs - fixAtMs, 0), capMs);
  if (elapsed === 0) return flight;
  const distanceKm = speed * KNOT_TO_KM_H * (elapsed / 3_600_000);
  const [lng, lat] = destination([flight.lng, flight.lat], heading, distanceKm);
  return { ...flight, lat, lng };
}

/** A whole feed batch reckoned to `nowMs` — see deadReckonFlight.
    Without a fix timestamp there is nothing honest to reckon from, so
    the batch passes through untouched. */
export function deadReckonFlights(
  flights: readonly ArFlightRow[],
  fixAtMs: number,
  nowMs: number,
  capMs: number = AR_RECKON_CAP_MS,
): ArFlightRow[] {
  if (!flights.length || !(fixAtMs > 0)) return flights.slice();
  return flights.map(f => deadReckonFlight(f, fixAtMs, nowMs, capMs));
}

/* ── Device orientation → camera basis ───────────────────────────────── */

type Vec3 = [number, number, number];
type Quat = [number, number, number, number]; // w, x, y, z

const toRad = (deg: number) => (deg * Math.PI) / 180;
const toDeg = (rad: number) => (rad * 180) / Math.PI;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function axisQuat(axis: 'x' | 'y' | 'z', deg: number): Quat {
  const half = toRad(deg) / 2;
  const s = Math.sin(half);
  const c = Math.cos(half);
  return axis === 'x' ? [c, s, 0, 0] : axis === 'y' ? [c, 0, s, 0] : [c, 0, 0, s];
}

function qMul(a: Quat, b: Quat): Quat {
  return [
    a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
    a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
    a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
  ];
}

function qRotate(q: Quat, v: Vec3): Vec3 {
  const [w, x, y, z] = q;
  // t = 2 · (q.xyz × v);  v' = v + w·t + (q.xyz × t)
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ];
}

const dot3 = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
function norm3(v: Vec3): Vec3 {
  const n = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / n, v[1] / n, v[2] / n];
}

/** The camera's frame in east-north-up coordinates. */
export interface ViewBasis {
  /** Unit vector the camera is looking along. */
  forward: Vec3;
  /** Unit vector toward the right edge of the screen. */
  right: Vec3;
  /** Unit vector toward the top edge of the screen. */
  up: Vec3;
  /** Compass bearing the camera centre points at, degrees 0–360. */
  headingDeg: number;
  /** Elevation of the camera centre, degrees above the horizon. */
  pitchDeg: number;
}

function basisFromForwardUp(forward: Vec3, upRaw: Vec3): ViewBasis {
  const f = norm3(forward);
  // Orthogonalise the up hint against the view direction, then build the
  // right vector from the pair (right = forward × up in ENU handedness,
  // verified against facing-north: forward north, up up → right east).
  const d = dot3(upRaw, f);
  const upOrtho = norm3([upRaw[0] - f[0] * d, upRaw[1] - f[1] * d, upRaw[2] - f[2] * d]);
  const right = norm3(cross3(f, upOrtho));
  const up = cross3(right, f);
  return {
    forward: f,
    right,
    up,
    headingDeg: (toDeg(Math.atan2(f[0], f[1])) + 360) % 360,
    pitchDeg: toDeg(Math.asin(clamp(f[2], -1, 1))),
  };
}

/**
 * Camera basis from one device-orientation reading. Alpha/beta/gamma are
 * the DeviceOrientationEvent angles (degrees); screenAngleDeg is the
 * screen's rotation from its natural orientation (screen.orientation
 * .angle). Null when any angle is missing — some devices fire the event
 * with nulls, and a basis built on a null is a lie.
 */
export function viewBasisFromOrientation(
  alpha: number | null,
  beta: number | null,
  gamma: number | null,
  screenAngleDeg: number,
): ViewBasis | null {
  if (alpha == null || beta == null || gamma == null) return null;
  if (!Number.isFinite(alpha) || !Number.isFinite(beta) || !Number.isFinite(gamma)) return null;
  // W3C composition order: alpha about Z, then beta about the new X,
  // then gamma about the new Y — q = qz ⊗ qx ⊗ qy.
  const q = qMul(qMul(axisQuat('z', alpha), axisQuat('x', beta)), axisQuat('y', gamma));
  const forward = qRotate(q, [0, 0, -1]); // the rear camera looks down device −Z
  const a = toRad(screenAngleDeg);
  const up = qRotate(q, [Math.sin(a), Math.cos(a), 0]); // screen-up in device coords
  return basisFromForwardUp(forward, up);
}

/**
 * Swing a basis around the vertical by `deltaDeg` of heading. iOS hands
 * us webkitCompassHeading — a direct compass reading of where the device
 * points — which is a better heading source than the Euler alpha; the
 * component measures the basis heading, and rotates the whole frame so
 * the heading matches it. Pitch and roll are untouched.
 */
export function rotateBasisToHeading(basis: ViewBasis, targetHeadingDeg: number): ViewBasis {
  const delta = targetHeadingDeg - basis.headingDeg;
  if (Math.abs(delta) < 0.01) return basis;
  // Rotating a vector by −delta about the up axis raises its bearing by
  // delta (bearings run clockwise, map rotations counter-).
  const t = toRad(-delta);
  const cos = Math.cos(t);
  const sin = Math.sin(t);
  const rot = (v: Vec3): Vec3 => [v[0] * cos - v[1] * sin, v[0] * sin + v[1] * cos, v[2]];
  const f = rot(basis.forward);
  return {
    forward: f,
    right: rot(basis.right),
    up: rot(basis.up),
    headingDeg: (targetHeadingDeg + 360) % 360,
    pitchDeg: basis.pitchDeg,
  };
}

/* ── Projection ──────────────────────────────────────────────────────── */

export interface ProjectedAircraft {
  flight: ArFlightRow;
  distanceKm: number;
  bearingDeg: number;
  elevationDeg: number;
  /** Screen position as fractions of width/height (0–1 inside the
      frame; the edge margin lets values stray slightly outside). */
  x: number;
  y: number;
}

export interface ProjectionResult {
  labels: ProjectedAircraft[];
  /** Aircraft inside the range + above-horizon filter, before the
      viewport cut and the label cap — the honest "in your sky" count. */
  inRange: number;
}

/**
 * Project the feed's aircraft into screen space for one camera basis.
 * `aspect` is the viewport width/height, used to derive the horizontal
 * FOV from AR_VFOV_DEG. Nearest first, capped at AR_MAX_LABELS.
 */
export function projectAircraft(
  observer: ArObserver,
  flights: readonly ArFlightRow[],
  basis: ViewBasis,
  aspect: number,
): ProjectionResult {
  const vFov = toRad(AR_VFOV_DEG);
  const hFov = 2 * Math.atan(Math.tan(vFov / 2) * Math.max(aspect, 0.1));
  const margin = toRad(AR_EDGE_MARGIN_DEG);
  const placed: ProjectedAircraft[] = [];
  let inRange = 0;
  for (const flight of flights) {
    if (flight?.grounded) continue;
    const pos = aircraftSkyPosition(observer, flight);
    if (!pos) continue;
    if (pos.distanceKm > AR_RANGE_KM) continue;
    if (pos.elevationDeg < AR_MIN_ELEVATION_DEG) continue;
    inRange++;
    const el = toRad(pos.elevationDeg);
    const brg = toRad(pos.bearingDeg);
    const dir: Vec3 = [
      Math.sin(brg) * Math.cos(el),
      Math.cos(brg) * Math.cos(el),
      Math.sin(el),
    ];
    const zc = dot3(dir, basis.forward);
    if (zc <= 0.02) continue; // behind the camera
    const ax = Math.atan2(dot3(dir, basis.right), zc);
    const ay = Math.atan2(dot3(dir, basis.up), zc);
    if (Math.abs(ax) > hFov / 2 + margin || Math.abs(ay) > vFov / 2 + margin) continue;
    placed.push({
      flight,
      distanceKm: pos.distanceKm,
      bearingDeg: pos.bearingDeg,
      elevationDeg: pos.elevationDeg,
      x: 0.5 + ax / hFov,
      y: 0.5 - ay / vFov,
    });
  }
  placed.sort((a, b) => a.distanceKm - b.distanceKm);
  return { labels: placed.slice(0, AR_MAX_LABELS), inRange };
}
