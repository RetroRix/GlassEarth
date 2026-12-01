import { NextResponse } from 'next/server';
import { MAPLARGE_CODE_RE, MapLargeMintError, mintMapLargeStreamUrl } from '../../maplarge';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Exchanges a Texas camera's MapLarge code for a fresh live-video URL.
 *
 * The URL carries a token that dies 600 s after minting, so it cannot be
 * catalogued — the viewer asks here at open time instead, shows the
 * camera's snapshot meanwhile, and swaps to video when this answers.
 * Nothing but a code is accepted: the code shape is validated against the
 * table's own pattern, and the only URL ever returned is the one MapLarge
 * minted for that code (itself host-checked in maplarge.ts). This is not
 * a proxy and fetches nothing a caller names.
 *
 * Caching follows the lifetimes, the way ../resolve does: a minted URL is
 * shared for 7 minutes (inside its 600 s token life, with margin), a
 * failure for 30 s (a cold minting service says nothing durable about the
 * camera), and concurrent opens of one camera share a single mint.
 */

const OK_TTL_MS = 7 * 60_000;
const FAIL_TTL_MS = 30_000;
const MAX_ENTRIES = 500;

const minted = new Map<string, { url: string; at: number }>();
const failed = new Map<string, { at: number; kind: string }>();
const inflight = new Map<string, Promise<string>>();

function evictOldest<V>(map: Map<string, V>) {
  if (map.size < MAX_ENTRIES) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}

function failureResponse(kind: string, code: string) {
  if (kind === 'not_found') return noStore({ stream_url: null, error: 'not_found', code }, 404);
  if (kind === 'timeout') return noStore({ stream_url: null, error: 'timeout', code }, 504);
  return noStore({ stream_url: null, error: 'upstream_unavailable', code }, 502);
}

/** Test seam — drops all cached mints and failures. */
export function clearTexasStreamCache(): void {
  minted.clear();
  failed.clear();
  inflight.clear();
}

function noStore(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

export async function GET(request: Request) {
  const code = new URL(request.url).searchParams.get('code') || '';
  if (!MAPLARGE_CODE_RE.test(code)) {
    return noStore({ stream_url: null, error: 'invalid_code' }, 400);
  }

  const hit = minted.get(code);
  if (hit && Date.now() - hit.at < OK_TTL_MS) {
    return noStore({ stream_url: hit.url, code, cached: true });
  }
  const priorFailure = failed.get(code);
  if (priorFailure && Date.now() - priorFailure.at < FAIL_TTL_MS) {
    return failureResponse(priorFailure.kind, code);
  }

  let pending = inflight.get(code);
  if (!pending) {
    pending = mintMapLargeStreamUrl(code)
      .then(url => {
        evictOldest(minted);
        minted.set(code, { url, at: Date.now() });
        failed.delete(code);
        return url;
      })
      .catch(err => {
        evictOldest(failed);
        failed.set(code, {
          at: Date.now(),
          kind: err instanceof MapLargeMintError ? err.kind : 'upstream',
        });
        throw err;
      })
      .finally(() => { inflight.delete(code); });
    inflight.set(code, pending);
  }

  try {
    const url = await pending;
    return noStore({ stream_url: url, code });
  } catch (err) {
    // A resolver failure is not a broken camera — the viewer keeps the
    // snapshot. Say which failure it was: a timeout is worth retrying on
    // the next open, a missing stream is a fact about the camera.
    return failureResponse(err instanceof MapLargeMintError ? err.kind : 'upstream', code);
  }
}
