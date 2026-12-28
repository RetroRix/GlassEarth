import { NextResponse } from 'next/server';
import { resolveTimelapseCameras } from '@/lib/timelapse-cameras';
import { blobEnabled, listFrames } from '@/lib/timelapse-store';

export const dynamic = 'force-dynamic';

/**
 * OSIRIS — timelapse read path for the panel.
 *
 * Without a connected Blob store (BLOB_READ_WRITE_TOKEN absent) the
 * answer is an honest { enabled: false } — the panel renders its
 * "storage not enabled yet" state and no frames are invented. With
 * storage on, each starter camera returns its real stored frames
 * (public Blob URLs, oldest first) inside the 24 h window.
 */
export async function GET() {
  const cameras = await resolveTimelapseCameras();
  const base = cameras.map((c) => ({
    id: c.id, found: c.found, name: c.name, city: c.city, country: c.country,
    lat: c.lat, lng: c.lng,
  }));
  if (!blobEnabled()) {
    return NextResponse.json(
      { enabled: false, reason: 'storage-not-enabled', cameras: base.map((c) => ({ ...c, frames: [] })) },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }
  const withFrames = await Promise.all(base.map(async (c) => {
    const frames = await listFrames(c.id).catch(() => []);
    return { ...c, frames: frames.map((f) => ({ ts: f.tsMs, url: f.url })) };
  }));
  return NextResponse.json(
    { enabled: true, cameras: withFrames },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
