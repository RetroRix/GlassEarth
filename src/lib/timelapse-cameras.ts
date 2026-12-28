import { readSnapshot, type Camera } from '@/lib/cctv-snapshot';
import { TIMELAPSE_CAMERA_IDS, snapshotUrlFor } from '@/lib/timelapse';

/**
 * OSIRIS — resolve the timelapse starter set against the live camera
 * catalogue. Ids are the only thing the timelapse code owns; names,
 * coordinates and feed URLs all come from the catalogue itself, so
 * a source-side rename or URL change flows through on the next
 * resolve instead of stranding the feature on stale copies.
 * Resolved metadata is cached in-module for 30 minutes (the
 * catalogue itself refreshes on a slower rhythm than that).
 */

export interface TimelapseCameraInfo {
  id: string;
  found: boolean;
  name: string;
  city: string;
  country: string;
  lat: number | null;
  lng: number | null;
  /** The camera's snapshot URL (possibly app-relative), or null. */
  snapshotUrl: string | null;
}

const CACHE_MS = 30 * 60_000;
let cache: { at: number; infos: TimelapseCameraInfo[] } | null = null;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number | null =>
  (typeof v === 'number' && Number.isFinite(v) ? v : null);

export async function resolveTimelapseCameras(): Promise<TimelapseCameraInfo[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.infos;
  const byId = new Map<string, Camera>();
  const snap = await readSnapshot().catch(() => null);
  if (snap?.regions) {
    for (const cams of Object.values(snap.regions)) {
      for (const c of cams) {
        const id = str(c.id);
        if (id && !byId.has(id)) byId.set(id, c);
      }
    }
  }
  const infos = TIMELAPSE_CAMERA_IDS.map((id) => {
    const c = byId.get(id);
    if (!c) {
      return { id, found: false, name: id, city: '', country: '', lat: null, lng: null, snapshotUrl: null };
    }
    return {
      id,
      found: true,
      name: str(c.name) || id,
      city: str(c.city),
      country: str(c.country),
      lat: num(c.lat),
      lng: num(c.lng),
      snapshotUrl: snapshotUrlFor(c),
    };
  });
  cache = { at: Date.now(), infos };
  return infos;
}
