import { cachedSource } from '@/lib/sourceCache';
import type { CctvCamera } from './types';

/**
 * DriveTexas (MapLarge) — the live-video side of TxDOT's cameras.
 *
 * TxDOT's own inventory (see texas.ts) publishes snapshots only: its rows
 * carry `hasSnapshot` and no video field at all. The same cameras also play
 * live video on drivetexas.org, whose map is a MapLarge app: a keyless
 * table API (`appgeo/cameraPoint`, 3,571 records) where each record carries
 * an HLS stream URL minted on request.
 *
 * Two facts shape everything here (measured in the 2026-12-01 spike):
 *   • The stream URL carries a JWT that lives exactly 600 s. URLs are
 *     resolved fresh at view time (see texas/stream/route.ts) and are
 *     NEVER written into the camera catalogue — only the camera's stable
 *     MapLarge code is, via the coordinate join below.
 *   • Minting is usually seconds but was observed at 29–110+ s when the
 *     service is cold, so every caller must tolerate a long wait and fall
 *     back to the snapshot.
 *
 * The join: MapLarge and TxDOT publish the same source coordinates (the
 * El Paso sample's median nearest-neighbour distance was 0.0 m), so a
 * camera's counterpart is its nearest MapLarge record within 250 m.
 * Names alone match only ~44% (formats differ: "IH10 @ YARBROUGH 29" vs
 * "IH-10 @ Yarbrough"), so name similarity is only a tiebreak among
 * near-equal distances, and assignment is one-to-one — at dense
 * interchanges several MapLarge records can share one nearest neighbour.
 */

export const MAPLARGE_API = 'https://dtx-e-cdn.maplarge.com/Api/ProcessDirect';
export const MAPLARGE_TABLE = 'appgeo/cameraPoint';

/** The only code shape the stream resolver will mint for: `TX_ELP_012`.
 *  The table's other records are portable message signs (`PCMS-CCTV-…`)
 *  and a test row — not resolvable camera streams. */
export const MAPLARGE_CODE_RE = /^TX_[A-Z]{3}_\d{1,4}$/;

/** How near a MapLarge record must be to count as the same camera. */
export const JOIN_RADIUS_M = 250;

const MAPLARGE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; GlassEarth/1.0; +https://www.glassearthlive.com)',
  Referer: 'https://drivetexas.org/',
};

export interface MapLargeCamera {
  /** Stable per-camera code, e.g. `TX_ELP_012`. */
  code: string;
  /** Display name at the source, e.g. "IH10 @ YARBROUGH 29". */
  description: string;
  lat: number;
  lng: number;
}

interface MapLargeQueryResult {
  /** Column name → row values, the API's columnar shape. */
  columns: Record<string, unknown[]>;
  total: number;
}

async function mapLargeQuery(
  sqlselect: string[],
  where: { col: string; test: string; value: string }[] | undefined,
  start: number,
  take: number,
  timeoutMs: number,
): Promise<MapLargeQueryResult> {
  const request = {
    action: 'table/query',
    query: {
      sqlselect,
      start,
      table: { name: MAPLARGE_TABLE },
      take,
      ...(where ? { where } : {}),
    },
  };
  const url = `${MAPLARGE_API}?request=${encodeURIComponent(JSON.stringify(request))}`;
  const response = await fetch(url, {
    headers: MAPLARGE_HEADERS,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`MapLarge HTTP ${response.status}`);
  const data = await response.json();
  if (data?.success !== true || typeof data?.data?.data !== 'object' || data.data.data === null) {
    throw new Error('MapLarge response is missing its data table');
  }
  const total = data?.data?.totals?.Records;
  return {
    columns: data.data.data as Record<string, unknown[]>,
    total: typeof total === 'number' && Number.isFinite(total) ? total : 0,
  };
}

/** `POINT (-106.404614 31.817401)` — WKT, longitude first. */
export function parseWktPoint(xy: unknown): { lat: number; lng: number } | null {
  if (typeof xy !== 'string') return null;
  const match = /^POINT \((-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)\)$/.exec(xy.trim());
  if (!match) return null;
  const lng = Number(match[1]);
  const lat = Number(match[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

/** One page of the camera table in row form. Records that cannot be a
 *  resolvable camera — no valid TX code, no coordinates — are dropped. */
export function parseMapLargeRows(columns: Record<string, unknown[]>): MapLargeCamera[] {
  const names = columns.name ?? [];
  const descriptions = columns.description ?? [];
  const points = columns.XY ?? [];
  const records: MapLargeCamera[] = [];
  for (let i = 0; i < names.length; i++) {
    const code = names[i];
    if (typeof code !== 'string' || !MAPLARGE_CODE_RE.test(code)) continue;
    const point = parseWktPoint(points[i]);
    if (!point) continue;
    const description = descriptions[i];
    records.push({
      code,
      description: typeof description === 'string' ? description : '',
      lat: point.lat,
      lng: point.lng,
    });
  }
  return records;
}

const TABLE_PAGE = 500;
const TABLE_PAGE_TIMEOUT_MS = 20_000;

async function fetchMapLargePage(start: number): Promise<{ records: MapLargeCamera[]; total: number }> {
  const { columns, total } = await mapLargeQuery(
    ['name', 'description', 'XY'], undefined, start, TABLE_PAGE, TABLE_PAGE_TIMEOUT_MS,
  );
  return { records: parseMapLargeRows(columns), total };
}

/** One retry: a single dropped page must not cost the whole table. */
async function fetchPageWithRetry(start: number): Promise<{ records: MapLargeCamera[]; total: number }> {
  try {
    return await fetchMapLargePage(start);
  } catch {
    return fetchMapLargePage(start);
  }
}

/**
 * The whole cameraPoint table (~3,571 records). A one-row probe learns
 * the total, then every page is fetched in parallel — the wall time is
 * one page's, not eight. (A single take-everything query was measured at
 * 105 s; a 500-row page at 1–6 s.) Any page failing twice fails the
 * fetch: a partial table would stamp a wrong, patchy join, where a
 * failed one simply serves the last good table (or, cold, leaves Texas
 * on stills — see texas.ts).
 */
export async function fetchMapLargeTable(): Promise<MapLargeCamera[]> {
  const probe = await mapLargeQuery(['name'], undefined, 0, 1, TABLE_PAGE_TIMEOUT_MS);
  const starts: number[] = [];
  for (let start = 0; start < probe.total; start += TABLE_PAGE) starts.push(start);
  if (!starts.length) starts.push(0);
  const pages = await Promise.all(starts.map(fetchPageWithRetry));
  const byCode = new Map<string, MapLargeCamera>();
  for (const page of pages) {
    for (const record of page.records) byCode.set(record.code, record);
  }
  return [...byCode.values()];
}

/**
 * The table changes when TxDOT adds or moves a camera — on the order of
 * weeks — while a refresh costs a fan-out of page queries, so it is cached
 * far longer than the 30-minute source default. Stale-on-error comes from
 * cachedSource: a failed refresh keeps serving the last good table.
 */
export const fetchMapLargeTableCached = cachedSource(
  'texas:maplarge-table',
  fetchMapLargeTable,
  12 * 60 * 60 * 1000,
);

// ── The join ──────────────────────────────────────────────────────────────

export function distanceM(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * rad / 2) ** 2
    + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin((lng2 - lng1) * rad / 2) ** 2;
  return 6_371_000 * 2 * Math.asin(Math.sqrt(a));
}

/** Name tokens the two sources can agree on: "IH-10 @ Yarbrough" and
 *  "IH10 @ YARBROUGH 29" both yield {IH10, YARBROUGH, …} — hyphens are
 *  dropped, not split on, so a road designation is one token either way. */
export function nameTokens(name: string): Set<string> {
  return new Set(
    name.toUpperCase().replace(/-/g, '').replace(/[^A-Z0-9]+/g, ' ').split(' ').filter(Boolean),
  );
}

/** Jaccard similarity of two camera names' token sets, 0–1. */
export function nameSimilarity(a: string, b: string): number {
  const tokensA = nameTokens(a);
  const tokensB = nameTokens(b);
  if (!tokensA.size || !tokensB.size) return 0;
  let shared = 0;
  for (const token of tokensA) if (tokensB.has(token)) shared++;
  return shared / (tokensA.size + tokensB.size - shared);
}

interface JoinPair {
  cameraIndex: number;
  recordIndex: number;
  distance: number;
  similarity: number;
}

/**
 * Stamp each catalogue camera with its MapLarge counterpart's code.
 * Candidates are pairs within JOIN_RADIUS_M; assignment is greedy and
 * one-to-one, nearest first, with name similarity breaking near-ties
 * (distances are bucketed to 10 cm — the sources share coordinates, so
 * genuine counterparts usually sit at exactly 0 m and the name decides
 * between co-located records at an interchange). Cameras with no
 * counterpart are returned untouched and stay stills.
 */
export function joinMapLargeCodes(cameras: CctvCamera[], table: MapLargeCamera[]): CctvCamera[] {
  if (!cameras.length || !table.length) return cameras;

  // Grid index over the MapLarge records so the pair search stays cheap:
  // a 0.01° cell is ~1 km, so the 3×3 neighbourhood covers the 250 m radius.
  const CELL = 0.01;
  const grid = new Map<string, number[]>();
  table.forEach((record, index) => {
    const key = `${Math.floor(record.lng / CELL)},${Math.floor(record.lat / CELL)}`;
    const bucket = grid.get(key);
    if (bucket) bucket.push(index); else grid.set(key, [index]);
  });

  const pairs: JoinPair[] = [];
  cameras.forEach((camera, cameraIndex) => {
    const cellLng = Math.floor(camera.lng / CELL);
    const cellLat = Math.floor(camera.lat / CELL);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (const recordIndex of grid.get(`${cellLng + dx},${cellLat + dy}`) ?? []) {
          const record = table[recordIndex];
          const distance = distanceM(camera.lat, camera.lng, record.lat, record.lng);
          if (distance > JOIN_RADIUS_M) continue;
          pairs.push({
            cameraIndex,
            recordIndex,
            distance,
            similarity: nameSimilarity(camera.name, record.description),
          });
        }
      }
    }
  });

  pairs.sort((a, b) =>
    Math.round(a.distance * 10) - Math.round(b.distance * 10)
    || b.similarity - a.similarity
    || a.distance - b.distance);

  const usedCameras = new Set<number>();
  const usedRecords = new Set<number>();
  const codeByCamera = new Map<number, string>();
  for (const pair of pairs) {
    if (usedCameras.has(pair.cameraIndex) || usedRecords.has(pair.recordIndex)) continue;
    usedCameras.add(pair.cameraIndex);
    usedRecords.add(pair.recordIndex);
    codeByCamera.set(pair.cameraIndex, table[pair.recordIndex].code);
  }

  if (!codeByCamera.size) return cameras;
  return cameras.map((camera, index) => {
    const code = codeByCamera.get(index);
    return code ? { ...camera, stream_code: code } : camera;
  });
}

// ── Minting ───────────────────────────────────────────────────────────────

export type MapLargeMintErrorKind = 'invalid_code' | 'not_found' | 'timeout' | 'upstream';

export class MapLargeMintError extends Error {
  kind: MapLargeMintErrorKind;
  constructor(kind: MapLargeMintErrorKind, message: string) {
    super(message);
    this.name = 'MapLargeMintError';
    this.kind = kind;
  }
}

/** A minted URL is only ever the SkyVDN HLS playlist for this camera —
 *  anything else the upstream returns is not handed to a player. */
export function isMintedStreamUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:'
      && parsed.hostname.endsWith('.skyvdn.com')
      && parsed.pathname.endsWith('/playlist.m3u8');
  } catch {
    return false;
  }
}

/**
 * Mint one camera's fresh stream URL. The token in it lives 600 s from
 * minting, so callers cache for minutes at most and never persist it.
 * Cold-service minting was observed past 100 s; the timeout is the
 * caller's budget, and a timeout is reported as one — not as a dead camera.
 */
export async function mintMapLargeStreamUrl(code: string, timeoutMs = 55_000): Promise<string> {
  if (!MAPLARGE_CODE_RE.test(code)) {
    throw new MapLargeMintError('invalid_code', `Not a MapLarge camera code: ${code}`);
  }
  let columns: Record<string, unknown[]>;
  try {
    ({ columns } = await mapLargeQuery(
      ['name', 'httpsurl'],
      [{ col: 'name', test: 'Equal', value: code }],
      0, 1, timeoutMs,
    ));
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new MapLargeMintError('timeout', `MapLarge mint for ${code} exceeded ${timeoutMs} ms`);
    }
    throw new MapLargeMintError('upstream', `MapLarge mint for ${code} failed: ${err instanceof Error ? err.message : err}`);
  }
  const url = columns.httpsurl?.[0];
  if (!isMintedStreamUrl(url)) {
    throw new MapLargeMintError('not_found', `MapLarge has no stream for ${code}`);
  }
  return url;
}
