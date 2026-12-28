/* ═══════════════════════════════════════════════════════════════
   Snapshot timelapse (#6) — pure core.

   A small starter set of snapshot cameras is polled every
   CAPTURE_INTERVAL_MS by an external scheduler hitting the
   protected capture route; frames land in Vercel Blob and the
   panel plays them back with a "last 24 h" scrub.

   Honesty rules:
   - Frames are real snapshots fetched from the camera's own feed
     URL at capture time — never generated, never backfilled. A
     camera whose feed fails simply has a gap, and the gap shows.
   - Identical consecutive frames (a frozen camera, a dead feed
     serving a stand-in still) are stored once, not padded out.
   - Retention is a hard 24 h window: older frames are deleted by
     the capture run, so "last 24 h" is literally true.
   - Camera coordinates and feed URLs are NEVER duplicated here:
     the starter set is a list of catalogue ids, resolved against
     the live catalogue at capture/read time.
   ═══════════════════════════════════════════════════════════════ */

/** How often the external scheduler should hit the capture route. */
export const CAPTURE_INTERVAL_MS = 10 * 60_000;
/** Frames older than this are deleted — the scrub window is honest. */
export const RETENTION_MS = 24 * 60 * 60_000;
/** Hard cap per camera, whatever the clock says. */
export const MAX_FRAMES_PER_CAMERA = 160;

/**
 * The starter set: photogenic snapshot cameras whose sources serve
 * a still image URL (no HLS frame-grabbing, no tokenised URLs).
 * Resolved against the live catalogue by id — if a source renames
 * or drops a camera, that camera reports "not in catalogue" rather
 * than pointing at a stale hand-copied URL.
 */
export const TIMELAPSE_CAMERA_IDS: readonly string[] = [
  'txdot-ELP-IH-10 @ TransMountain', // El Paso — I-10 at the Franklin Mountains
  'txdot-ELP-SH-178/Artcraft @ Upper valley', // El Paso — west side / Upper Valley
  'is-7001-0', // Hellisheiði, Iceland (Vegagerðin)
  'is-7046-124', // Kambaskriður, Iceland (Vegagerðin)
  'fin-C01503', // Inkoo weather camera, Finland (Fintraffic)
  'sky-it-trevi', // Trevi Fountain, Rome (SkylineWebcams)
];

/** Blob-safe path segment for a catalogue id (ids carry spaces, @, /). */
export function cameraSlug(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

export interface TimelapseFrameRef {
  tsMs: number;
  /** First 8 hex chars of the frame's SHA-256 — the dedupe key. */
  hash: string;
  pathname: string;
  url: string;
}

/** Frame pathnames: timelapse/<slug>/<tsMs>-<hash8>.jpg — the name
 *  alone carries everything the read path needs to sort and dedupe. */
export function framePathname(cameraId: string, tsMs: number, hash: string): string {
  return `timelapse/${cameraSlug(cameraId)}/${tsMs}-${hash}.jpg`;
}

export function parseFramePathname(pathname: string): { tsMs: number; hash: string } | null {
  const m = /^timelapse\/[^/]+\/(\d{10,})-([0-9a-f]{8})\.jpg$/i.exec(pathname);
  if (!m) return null;
  const tsMs = Number(m[1]);
  return Number.isFinite(tsMs) ? { tsMs, hash: m[2].toLowerCase() } : null;
}

/**
 * The snapshot URL a catalogue record actually offers, or null when
 * the camera has no still-image feed we may poll. feed_url is the
 * catalogue's snapshot field (a direct image URL, one of this app's
 * own snapshot routes, or its proxy form); stream_url counts only
 * when the record itself types it as a still.
 */
export function snapshotUrlFor(camera: Record<string, unknown>): string | null {
  const feed = camera.feed_url;
  if (typeof feed === 'string' && feed) return feed;
  const stream = camera.stream_url;
  if (typeof stream === 'string' && stream && camera.stream_type === 'jpg') return stream;
  return null;
}

export interface CapturePlan {
  /** True when the freshly fetched frame should be stored. */
  store: boolean;
  /** Why not, when store is false. */
  skipReason: 'duplicate' | null;
  /** Pathnames to delete (past retention / over the cap). */
  prune: string[];
}

/**
 * Decide what one capture does for one camera: store the new frame
 * unless it is byte-identical to the newest stored one, and prune
 * everything outside the retention window / frame cap.
 */
export function planCapture(
  existing: TimelapseFrameRef[],
  newHash: string,
  nowMs: number,
): CapturePlan {
  const sorted = [...existing].sort((a, b) => a.tsMs - b.tsMs);
  const newest = sorted[sorted.length - 1];
  const duplicate = Boolean(newest && newest.hash === newHash);

  const keepAfter = nowMs - RETENTION_MS;
  const survivors = sorted.filter((f) => f.tsMs >= keepAfter);
  const prune = sorted.filter((f) => f.tsMs < keepAfter).map((f) => f.pathname);
  // Cap counts the frame about to land (when it lands).
  const over = survivors.length + (duplicate ? 0 : 1) - MAX_FRAMES_PER_CAMERA;
  if (over > 0) prune.push(...survivors.slice(0, over).map((f) => f.pathname));

  return { store: !duplicate, skipReason: duplicate ? 'duplicate' : null, prune };
}

/** Is this byte string plausibly a JPEG or PNG snapshot? Some DOT
 *  endpoints answer 200 with an HTML error page; the magic bytes
 *  are the honest check. */
export function looksLikeImage(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  // JPEG: FF D8 FF · PNG: 89 50 4E 47 · GIF: 47 49 46 · WebP: RIFF....WEBP
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true;
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return true;
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return true;
  return false;
}
