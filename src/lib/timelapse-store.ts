import { createHash } from 'node:crypto';
import { del, list, put } from '@vercel/blob';
import {
  cameraSlug, framePathname, parseFramePathname, type TimelapseFrameRef,
} from '@/lib/timelapse';

/**
 * OSIRIS — timelapse frame storage, backed by Vercel Blob.
 *
 * The store exists the moment Rick enables Blob on the project:
 * BLOB_READ_WRITE_TOKEN is injected by Vercel automatically when a
 * Blob store is connected, and every function here keys off its
 * presence. Without the token the feature is DISABLED — routes say
 * so plainly and no frame is ever faked, cached locally, or parked
 * somewhere the panel would mistake for real storage.
 */

export function blobEnabled(): boolean {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN);
}

export function frameHash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 8);
}

/** All stored frames for one camera, oldest first. */
export async function listFrames(cameraId: string): Promise<TimelapseFrameRef[]> {
  const prefix = `timelapse/${cameraSlug(cameraId)}/`;
  const out: TimelapseFrameRef[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ prefix, cursor, limit: 1000 });
    for (const b of page.blobs) {
      const parsed = parseFramePathname(b.pathname);
      if (parsed) out.push({ ...parsed, pathname: b.pathname, url: b.url });
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return out.sort((a, b) => a.tsMs - b.tsMs);
}

export async function putFrame(cameraId: string, tsMs: number, bytes: Uint8Array): Promise<TimelapseFrameRef> {
  const hash = frameHash(bytes);
  const pathname = framePathname(cameraId, tsMs, hash);
  const blob = await put(pathname, Buffer.from(bytes), {
    access: 'public',
    contentType: 'image/jpeg',
    addRandomSuffix: false,
  });
  return { tsMs, hash, pathname, url: blob.url };
}

export async function deleteFrames(pathnames: string[]): Promise<void> {
  if (pathnames.length === 0) return;
  await del(pathnames);
}
