/* ═══════════════════════════════════════════════════════════════
   NASA Deep Space Network — live status (DSN Now).

   Source: NASA's public DSN Now feed (eyes.nasa.gov/dsn), the same
   data the DSN Now page renders: every dish at the three complexes
   (Goldstone, Madrid, Canberra), the spacecraft each dish is in
   contact with, signal direction and band, downlink data rate, and —
   when the feed publishes them — range and round-trip light time.

   Honesty rules, same as everywhere in this app:
   - Only what the feed reports is shown. The feed mixes numbers
     with "NaN" strings and uses -1 as a no-data sentinel for range /
     RTLT; both become null here ("not reported"), never 0.
   - A dish with no signals listed is shown as having no reported
     contact — never dressed up as idle or busy by invention.
   - Spacecraft short codes are expanded only where the mapping is
     certain; an unknown code is shown as the code itself.
   - The complex coordinates below are the published locations of
     the three DSN communications complexes (fixed NASA landmarks).
   ═══════════════════════════════════════════════════════════════ */

export interface DsnSignal {
  direction: 'up' | 'down';
  band: string;
  active: boolean;
  /** Downlink (or uplink) data rate in bits/second, when reported. */
  dataRateBps: number | null;
  targetCode: string;
}

export interface DsnTarget {
  code: string;
  /** Expanded name when the code is certainly known, else the code. */
  name: string;
  rangeKm: number | null;
  /** Round-trip light time, seconds, when the feed publishes it. */
  rtltSec: number | null;
}

export interface DsnDish {
  /** "DSS14" form. */
  id: string;
  azimuthDeg: number | null;
  elevationDeg: number | null;
  /** The feed's own activity description, verbatim. */
  activity: string;
  signals: DsnSignal[];
  targets: DsnTarget[];
}

export interface DsnComplex {
  id: 'goldstone' | 'madrid' | 'canberra';
  name: string;
  place: string;
  lat: number;
  lng: number;
  dishes: DsnDish[];
}

export interface DsnSnapshot {
  /** Feed timestamp (its own clock), epoch ms. */
  timeMs: number;
  complexes: DsnComplex[];
}

/** The three complexes and the dishes the feed keys to each. Dish
 *  numbers are the feed's own keys (DSS numbers without the prefix). */
export const DSN_COMPLEXES: ReadonlyArray<{
  id: DsnComplex['id']; name: string; place: string; lat: number; lng: number; dishNumbers: number[];
}> = [
  {
    id: 'goldstone', name: 'Goldstone', place: 'Mojave Desert, California, USA',
    lat: 35.4267, lng: -116.8900, dishNumbers: [14, 23, 24, 25, 26],
  },
  {
    id: 'madrid', name: 'Madrid', place: 'Robledo de Chavela, Spain',
    lat: 40.4314, lng: -4.2481, dishNumbers: [53, 54, 55, 56],
  },
  {
    id: 'canberra', name: 'Canberra', place: 'Tidbinbilla, Australia',
    lat: -35.3989, lng: 148.9817, dishNumbers: [34, 35, 36, 43],
  },
];

/** DSN spacecraft short codes → names, only where certain. Anything
 *  not listed renders as its raw code. */
export const SPACECRAFT_NAMES: Readonly<Record<string, string>> = {
  VGR1: 'Voyager 1',
  VGR2: 'Voyager 2',
  MRO: 'Mars Reconnaissance Orbiter',
  MSL: 'Curiosity rover (MSL)',
  M20: 'Perseverance rover (Mars 2020)',
  MVN: 'MAVEN',
  ODY: 'Mars Odyssey',
  JNO: 'Juno',
  LRO: 'Lunar Reconnaissance Orbiter',
  ACE: 'ACE (Advanced Composition Explorer)',
  WIND: 'Wind',
  DSCOVR: 'DSCOVR',
  CAPS: 'CAPSTONE',
  NH: 'New Horizons',
  ORX: 'OSIRIS-REx',
  SOLO: 'Solar Orbiter',
  PSP: 'Parker Solar Probe',
  LUCY: 'Lucy',
  JWST: 'James Webb Space Telescope',
  JUICE: 'JUICE (Jupiter Icy Moons Explorer)',
  HERA: 'Hera',
  DSN: 'DSN (network test)',
};

export function spacecraftName(code: string): string {
  return SPACECRAFT_NAMES[code] ?? code;
}

/** The feed mixes real numbers, numeric strings and "NaN" strings.
 *  Anything that isn't a finite number is "not reported" → null. */
function numOrNull(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Range / RTLT use -1 (and 0) as no-data sentinels. */
function positiveOrNull(v: unknown): number | null {
  const n = numOrNull(v);
  return n !== null && n > 0 ? n : null;
}

interface RawSignal {
  active?: unknown; band?: unknown; dir?: unknown; rate?: unknown; tgt?: unknown;
}
interface RawDish {
  az?: unknown; el?: unknown; desc?: unknown;
  sigs?: RawSignal[];
  tgts?: Record<string, { rng?: unknown; rtlt?: unknown }>;
}

/**
 * Normalise one DSN Now JSON payload ({ time, dishes: { "14": … } })
 * into a snapshot. Returns null when the payload isn't recognisably
 * the DSN feed at all — the route then treats it as a feed failure
 * rather than rendering an empty network.
 */
export function parseDsn(raw: unknown): DsnSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const body = raw as { time?: unknown; dishes?: unknown };
  const dishes = body.dishes;
  if (!dishes || typeof dishes !== 'object') return null;
  const timeSec = numOrNull(body.time);
  if (timeSec === null) return null;

  const byNumber = dishes as Record<string, RawDish>;
  const complexes: DsnComplex[] = DSN_COMPLEXES.map((c) => {
    const list: DsnDish[] = [];
    for (const n of c.dishNumbers) {
      const d = byNumber[String(n)];
      if (!d) continue;
      const signals: DsnSignal[] = (Array.isArray(d.sigs) ? d.sigs : []).flatMap((s) => {
        const code = typeof s?.tgt === 'string' ? s.tgt.trim() : '';
        if (!code) return [];
        return [{
          direction: s.dir === 'up' ? 'up' as const : 'down' as const,
          band: typeof s.band === 'string' && s.band ? s.band : '—',
          active: s.active === true,
          dataRateBps: positiveOrNull(s.rate),
          targetCode: code,
        }];
      });
      const targets: DsnTarget[] = Object.entries(d.tgts ?? {}).map(([code, t]) => ({
        code,
        name: spacecraftName(code),
        rangeKm: positiveOrNull(t?.rng),
        rtltSec: positiveOrNull(t?.rtlt),
      }));
      list.push({
        id: `DSS${n}`,
        azimuthDeg: numOrNull(d.az),
        elevationDeg: numOrNull(d.el),
        activity: typeof d.desc === 'string' ? d.desc : '',
        signals,
        targets,
      });
    }
    return { id: c.id, name: c.name, place: c.place, lat: c.lat, lng: c.lng, dishes: list };
  });

  // A payload with no recognisable dish at any complex is a feed
  // failure wearing the right shape — refuse it.
  if (complexes.every((c) => c.dishes.length === 0)) return null;
  return { timeMs: timeSec * 1000, complexes };
}

/** Dishes at a complex currently in contact with a spacecraft. */
export function activeDishes(c: DsnComplex): DsnDish[] {
  return c.dishes.filter((d) => d.targets.length > 0 || d.signals.length > 0);
}

/** Distinct spacecraft a complex is in contact with, by code. */
export function complexTargets(c: DsnComplex): DsnTarget[] {
  const seen = new Map<string, DsnTarget>();
  for (const d of c.dishes) for (const t of d.targets) if (!seen.has(t.code)) seen.set(t.code, t);
  return [...seen.values()];
}

export function formatRate(bps: number | null): string {
  if (bps === null || !Number.isFinite(bps) || bps <= 0) return '';
  if (bps >= 1e6) return `${trimNum(bps / 1e6)} Mbps`;
  if (bps >= 1e3) return `${trimNum(bps / 1e3)} kbps`;
  return `${Math.round(bps)} bps`;
}

function trimNum(n: number): string {
  return String(Math.round(n * 100) / 100);
}

export function formatRange(km: number | null): string {
  if (km === null || !Number.isFinite(km) || km <= 0) return '';
  return `${Math.round(km).toLocaleString('en-US')} km`;
}

/** Round-trip light time as the feed reports it: "42 s" / "18 min 12 s" / "2 h 5 min". */
export function formatRtlt(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec) || sec <= 0) return '';
  const s = Math.round(sec);
  if (s < 120) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

/** One popup line per dish in contact: "DSS35 · Curiosity rover (MSL) ↑X ↓X". */
export interface DsnPopupContact { dish: string; target: string; name: string; dirs: string }

export function popupContacts(c: DsnComplex): DsnPopupContact[] {
  const out: DsnPopupContact[] = [];
  for (const d of c.dishes) {
    const byTarget = new Map<string, Set<string>>();
    for (const s of d.signals) {
      if (!byTarget.has(s.targetCode)) byTarget.set(s.targetCode, new Set());
      byTarget.get(s.targetCode)!.add(s.direction === 'up' ? '↑' : '↓');
    }
    for (const t of d.targets) {
      if (!byTarget.has(t.code)) byTarget.set(t.code, new Set());
    }
    for (const [code, dirs] of byTarget) {
      out.push({ dish: d.id, target: code, name: spacecraftName(code), dirs: [...dirs].join('') });
    }
  }
  return out;
}

/** The three complexes as map features. Properties are strings /
 *  numbers only (MapLibre feature state), with the contact list
 *  JSON-encoded like the launches layer does. */
export function dsnToGeoJson(snap: DsnSnapshot): GeoJSON.FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: snap.complexes.map((c) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [c.lng, c.lat] },
      properties: {
        complexId: c.id,
        name: c.name,
        place: c.place,
        dishCount: c.dishes.length,
        activeCount: activeDishes(c).length,
        targetCount: complexTargets(c).length,
        contactsJson: JSON.stringify(popupContacts(c)),
      },
    })),
  };
}
