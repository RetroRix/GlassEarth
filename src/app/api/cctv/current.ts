import type { CctvCamera } from './types';

/**
 * OSIRIS — shared freshness helpers for camera sources, ported from
 * upstream OSIRIS (queensland.ts / norway.ts, which Glass Earth never
 * took) for the scenic-camera bundle of 2026-12-28 (MeteoSwiss,
 * GLERL, NPS, ESO, Japan parks, Mackinac, Shizuoka, TOPR, Wellington).
 *
 * A camera that has stopped keeps its last picture online, and an old
 * picture presented as current is a false claim. Sources whose
 * pictures carry a Last-Modified therefore run them through
 * currentOnly: a picture that is gone, too old, or a known
 * "unavailable" card (by byte size) is left out. A check that fails
 * on our side says nothing about the camera, so it keeps its place.
 */

const UA = 'OSIRIS/5.0 (+https://osirisai.live)';
/** Default: a picture three hours old means the camera has stopped. */
export const STALE_MS = 3 * 60 * 60 * 1000;
const CHECKS_AT_ONCE = 24;
/**
 * The checks stop here, so a region stays inside the route's budget;
 * a camera not reached by then keeps its place, as one whose check
 * fails does.
 */
const CHECK_BUDGET_MS = 5000;

export interface PictureRules {
  /** How old a picture may be. */
  staleMs?: number;
  /** Byte sizes of the agency's "camera unavailable" cards. */
  cards?: ReadonlySet<number>;
}

/** Whether a camera's picture is current (see the header note). */
async function isCurrent(cam: CctvCamera, now: number, { staleMs = STALE_MS, cards }: PictureRules): Promise<boolean> {
  try {
    const res = await fetch(cam.feed_url!, { method: 'HEAD', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(3000) });
    if (!res.ok || cards?.has(Number(res.headers.get('content-length')))) return false;
    const modified = Date.parse(res.headers.get('last-modified') ?? '');
    return !Number.isFinite(modified) || now - modified < staleMs;
  } catch {
    return true;
  }
}

/** The cameras whose pictures are current, checked CHECKS_AT_ONCE at a time for at most `budgetMs`. */
export async function currentOnly(
  cams: CctvCamera[], now = Date.now(), budgetMs = CHECK_BUDGET_MS, rules: PictureRules = {},
): Promise<CctvCamera[]> {
  const keep = cams.map(() => true);
  const deadline = Date.now() + budgetMs;
  let next = 0;
  const worker = async () => {
    while (next < cams.length && Date.now() < deadline) {
      const i = next++;
      keep[i] = await isCurrent(cams[i], now, rules);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CHECKS_AT_ONCE, cams.length) }, worker));
  return cams.filter((_, i) => keep[i]);
}

/**
 * One camera per spot: webcams that look out in different directions
 * from one building share its position, and a spot shows one of them
 * (upstream norway.ts, where the pattern was named).
 */
export function onePerSite(cams: CctvCamera[]): CctvCamera[] {
  const bySpot = new Map<string, CctvCamera>();
  for (const cam of [...cams].sort((a, b) => a.id.localeCompare(b.id))) {
    const spot = `${cam.lat},${cam.lng}`;
    if (!bySpot.has(spot)) bySpot.set(spot, cam);
  }
  return [...bySpot.values()];
}
