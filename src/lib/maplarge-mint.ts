/**
 * MapLarge stream minting that runs in the VISITOR'S browser.
 *
 * Why the browser has to do this itself (found 2026-12-01, after the
 * Texas live-video build shipped with a server-side resolver): the
 * SkyVDN stream token is bound to the network identity that mints /
 * first plays it. A URL minted by our server (Vercel's egress) answers
 * 401 to the visitor's browser — measured directly: resolver-minted
 * URLs for TX_ELP_012 / TX_ELP_250 returned 401 from any other network,
 * while a token minted from the same machine that played it returned
 * 200 across playlist, chunklist and segment. DriveTexas never hits
 * this because its page queries MapLarge directly, so the minter and
 * the player are the same browser. This module mirrors that: the query
 * below is the same keyless ProcessDirect call DriveTexas makes.
 *
 * Both services answer CORS `Access-Control-Allow-Origin: *`
 * (MapLarge's API and SkyVDN's playlist/chunklist/segments — verified
 * 2026-12-01), so a browser on glassearthlive.com can mint and play
 * without any proxy.
 *
 * The server-side resolver (`/api/cctv/texas/stream`) remains as a
 * fallback for visitors whose network blocks MapLarge directly; a
 * server-minted URL still plays when the visitor happens to be its
 * first player.
 */

export const MAPLARGE_API_URL = 'https://dtx-e-cdn.maplarge.com/Api/ProcessDirect';
export const MAPLARGE_TABLE_NAME = 'appgeo/cameraPoint';

/** The only code shape worth minting for: `TX_ELP_012`. Mirrors the
 *  server module's MAPLARGE_CODE_RE (src/app/api/cctv/maplarge.ts). */
export const MAPLARGE_CODE_PATTERN = /^TX_[A-Z]{3}_\d{1,4}$/;

/** The ProcessDirect URL that mints one camera's stream URL. */
export function buildMapLargeMintUrl(code: string): string {
  const request = {
    action: 'table/query',
    query: {
      sqlselect: ['name', 'httpsurl'],
      start: 0,
      table: { name: MAPLARGE_TABLE_NAME },
      take: 1,
      where: [{ col: 'name', test: 'Equal', value: code }],
    },
  };
  return `${MAPLARGE_API_URL}?request=${encodeURIComponent(JSON.stringify(request))}`;
}

/** A minted URL is accepted only in the one shape SkyVDN serves:
 *  https, a *.skyvdn.com host, a /playlist.m3u8 path. Same rule the
 *  server module applies (isMintedStreamUrl there). */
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

/** Pull the stream URL out of a ProcessDirect response, or null when
 *  the response does not carry a usable one. */
export function extractMintedStreamUrl(data: unknown): string | null {
  const envelope = data as { success?: unknown; data?: { data?: { httpsurl?: unknown } } } | null;
  if (!envelope || envelope.success !== true) return null;
  const rows = envelope.data?.data?.httpsurl;
  if (!Array.isArray(rows)) return null;
  return isMintedStreamUrl(rows[0]) ? rows[0] : null;
}

/**
 * Mint a fresh stream URL for `code` from this browser. Resolves with
 * the URL; rejects on any failure (bad code, HTTP error, timeout, a
 * response with no usable URL) — the caller falls back, the camera
 * stays a snapshot, nothing is faked.
 */
export async function mintStreamUrlInBrowser(code: string, timeoutMs = 60_000): Promise<string> {
  if (!MAPLARGE_CODE_PATTERN.test(code)) {
    throw new Error(`Not a MapLarge camera code: ${code}`);
  }
  const response = await fetch(buildMapLargeMintUrl(code), {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`MapLarge HTTP ${response.status}`);
  const url = extractMintedStreamUrl(await response.json());
  if (!url) throw new Error(`MapLarge has no stream for ${code}`);
  return url;
}
