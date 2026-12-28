import { NextResponse } from 'next/server';
import { parseDsn, type DsnSnapshot } from '@/lib/dsn';

export const dynamic = 'force-dynamic';

/**
 * OSIRIS — NASA Deep Space Network live status, from DSN Now
 * (eyes.nasa.gov/dsn/data/dsn.json — NASA's public, keyless feed).
 * The browser never calls NASA directly (third-party hosts fail on
 * restrictive networks, and the feed deserves one polite client):
 * this route polls server-side, normalises through lib/dsn, and
 * caches for 60 seconds — the feed itself republishes every few
 * seconds, but dish contacts change on minute scales. On an upstream
 * failure the last good body is served stale rather than nothing;
 * with no cache at all, an honest 502 — the layer then says the
 * feed is unreachable instead of inventing dish targets.
 */

const DSN_URL = 'https://eyes.nasa.gov/dsn/data/dsn.json';
const TTL_MS = 60 * 1000;

interface DsnBody {
  snapshot: DsnSnapshot;
  generatedAt: string;
}

let cached: { body: DsnBody; expiresAt: number } | null = null;

export async function GET() {
  if (!cached || Date.now() > cached.expiresAt) {
    try {
      const res = await fetch(DSN_URL, {
        signal: AbortSignal.timeout(15_000),
        cache: 'no-store',
        headers: { 'User-Agent': 'GlassEarth/1.0 (glassearthlive.com)' },
      });
      if (!res.ok) throw new Error(`DSN feed ${res.status}`);
      const snapshot = parseDsn(await res.json());
      if (!snapshot) throw new Error('DSN feed returned an unrecognised payload');
      cached = {
        body: { snapshot, generatedAt: new Date().toISOString() },
        expiresAt: Date.now() + TTL_MS,
      };
    } catch (e) {
      console.warn('[OSIRIS] dsn:', e);
      if (!cached) return NextResponse.json({ error: 'DSN status unavailable' }, { status: 502 });
    }
  }
  return NextResponse.json(cached.body, { headers: { 'Cache-Control': 'public, max-age=30' } });
}
