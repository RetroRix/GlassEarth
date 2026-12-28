import { NextResponse, type NextRequest } from 'next/server';
import { timingSafeEqual } from 'node:crypto';
import { resolveTimelapseCameras } from '@/lib/timelapse-cameras';
import { blobEnabled, deleteFrames, frameHash, listFrames, putFrame } from '@/lib/timelapse-store';
import { looksLikeImage, planCapture } from '@/lib/timelapse';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * OSIRIS — timelapse capture trigger.
 *
 * Vercel Hobby has no usable cron for a 10-minute cadence, so an
 * external scheduler (cron-job.org or similar, free) pokes this
 * route every 10 minutes. It is NOT public: the caller must send
 *   Authorization: Bearer <TIMELAPSE_CRON_SECRET>
 * with the secret set in the project's environment. Both gates are
 * honest about being shut:
 *   - secret unset      → 503 capture-not-configured
 *   - wrong secret      → 401
 *   - Blob not enabled  → 503 storage-not-enabled (nothing captured,
 *                          nothing faked — the scheduler's log shows
 *                          the failure until storage is switched on)
 *
 * Each run polls the starter set once (6 cameras), stores new frames
 * to Blob, skips byte-identical repeats, and prunes frames past the
 * 24 h retention window.
 */

function authorized(req: NextRequest, secret: string): boolean {
  const given = req.headers.get('authorization') ?? '';
  const expected = `Bearer ${secret}`;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function handle(req: NextRequest) {
  const secret = process.env.TIMELAPSE_CRON_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: 'capture-not-configured', detail: 'TIMELAPSE_CRON_SECRET is not set in the project environment.' },
      { status: 503 },
    );
  }
  if (!authorized(req, secret)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  if (!blobEnabled()) {
    return NextResponse.json(
      { error: 'storage-not-enabled', detail: 'BLOB_READ_WRITE_TOKEN is absent — enable Vercel Blob on the project first.' },
      { status: 503 },
    );
  }

  const origin = req.nextUrl.origin;
  const cameras = await resolveTimelapseCameras();
  const results: Array<Record<string, unknown>> = [];

  for (const cam of cameras) {
    if (!cam.found) {
      results.push({ id: cam.id, status: 'skipped', reason: 'not-in-catalogue' });
      continue;
    }
    if (!cam.snapshotUrl) {
      results.push({ id: cam.id, status: 'skipped', reason: 'no-snapshot-url' });
      continue;
    }
    try {
      const url = cam.snapshotUrl.startsWith('/') ? `${origin}${cam.snapshotUrl}` : cam.snapshotUrl;
      const res = await fetch(url, {
        signal: AbortSignal.timeout(15_000),
        cache: 'no-store',
        headers: { 'User-Agent': 'GlassEarth/1.0 (glassearthlive.com)' },
      });
      if (!res.ok) throw new Error(`snapshot fetch ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (!looksLikeImage(bytes)) {
        results.push({ id: cam.id, status: 'error', reason: 'feed did not return an image' });
        continue;
      }
      const now = Date.now();
      const existing = await listFrames(cam.id);
      const plan = planCapture(existing, frameHash(bytes), now);
      if (plan.store) await putFrame(cam.id, now, bytes);
      if (plan.prune.length) await deleteFrames(plan.prune);
      results.push({
        id: cam.id,
        status: plan.store ? 'stored' : 'duplicate',
        bytes: bytes.length,
        pruned: plan.prune.length,
      });
    } catch (e) {
      results.push({ id: cam.id, status: 'error', reason: String(e).slice(0, 140) });
    }
  }

  return NextResponse.json({ ok: true, at: new Date().toISOString(), results });
}

export const POST = handle;
export const GET = handle;
