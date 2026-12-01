import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  distanceM,
  fetchMapLargeTable,
  isMintedStreamUrl,
  joinMapLargeCodes,
  MapLargeMintError,
  mintMapLargeStreamUrl,
  nameSimilarity,
  parseMapLargeRows,
  parseWktPoint,
  type MapLargeCamera,
} from './maplarge';
import type { CctvCamera } from './types';
import { clearSourceCache } from '@/lib/sourceCache';

afterEach(() => { vi.unstubAllGlobals(); clearSourceCache(); });

const tableResponse = (columns: Record<string, unknown[]>, total: number) =>
  Response.json({ success: true, data: { data: columns, totals: { Records: total } } });

describe('parseWktPoint', () => {
  it('parses WKT points as longitude first', () => {
    expect(parseWktPoint('POINT (-106.404614 31.817401)')).toEqual({ lat: 31.817401, lng: -106.404614 });
  });
  it('rejects malformed and out-of-range points', () => {
    expect(parseWktPoint('POINT (-106.4)')).toBeNull();
    expect(parseWktPoint('POINT (-190 31)')).toBeNull();
    expect(parseWktPoint('POINT (abc def)')).toBeNull();
    expect(parseWktPoint(null)).toBeNull();
    expect(parseWktPoint(42)).toBeNull();
  });
});

describe('parseMapLargeRows', () => {
  it('keeps resolvable cameras and drops signs, test rows and bad coordinates', () => {
    const rows = parseMapLargeRows({
      name: ['TX_ELP_012', 'PCMS-CCTV-915-4552', 'Paris_test_WWD', 'TX_ELP_250'],
      description: ['IH10 @ YARBROUGH 29', 'sign', 'test', 'Montana @ Saul Kleinfeld'],
      XY: ['POINT (-106.404614 31.817401)', 'POINT (-106.4 31.8)', 'POINT (-106.4 31.8)', 'not a point'],
    });
    expect(rows).toEqual([
      { code: 'TX_ELP_012', description: 'IH10 @ YARBROUGH 29', lat: 31.817401, lng: -106.404614 },
    ]);
  });
});

describe('distance and name similarity', () => {
  it('measures metres between coordinates', () => {
    expect(distanceM(31.817401, -106.404614, 31.817401, -106.404614)).toBe(0);
    // ~1.16 km south along Airport Blvd, El Paso.
    const d = distanceM(31.817401, -106.404614, 31.806978, -106.404443);
    expect(d).toBeGreaterThan(1100);
    expect(d).toBeLessThan(1250);
  });
  it('scores the two sources’ name formats as similar, unrelated names as not', () => {
    expect(nameSimilarity('IH-10 @ Yarbrough', 'IH10 @ YARBROUGH 29')).toBeGreaterThan(0.5);
    expect(nameSimilarity('IH-10 @ Yarbrough', 'Montana @ Saul Kleinfeld')).toBe(0);
  });
});

const cam = (name: string, lat: number, lng: number): CctvCamera => ({
  id: `txdot-ELP-${name}`, lat, lng, name, city: 'El Paso', country: 'US',
  source: 'TxDOT', stream_type: 'jpg', feed_url: '/api/cctv/texas/snapshot?district=ELP&id=x',
});
const rec = (code: string, description: string, lat: number, lng: number): MapLargeCamera =>
  ({ code, description, lat, lng });

describe('joinMapLargeCodes', () => {
  it('stamps the code on a co-located camera without mutating the original', () => {
    const camera = cam('IH-10 @ Yarbrough', 31.817401, -106.404614);
    const [joined] = joinMapLargeCodes([camera], [rec('TX_ELP_012', 'IH10 @ YARBROUGH 29', 31.817401, -106.404614)]);
    expect(joined.stream_code).toBe('TX_ELP_012');
    expect(joined.stream_type).toBe('jpg');
    expect(joined).not.toBe(camera);
    expect(camera.stream_code).toBeUndefined();
  });
  it('leaves cameras with no counterpart within 250 m untouched', () => {
    const camera = cam('IH-10 @ Yarbrough', 31.817401, -106.404614);
    // ~330 m north: outside the join radius.
    const far = rec('TX_ELP_012', 'IH10 @ YARBROUGH 29', 31.820401, -106.404614);
    const [joined] = joinMapLargeCodes([camera], [far]);
    expect(joined).toBe(camera);
    expect(joined.stream_code).toBeUndefined();
  });
  it('prefers the nearer record, and the name match among co-located records', () => {
    const camera = cam('IH-10 @ Yarbrough', 31.817401, -106.404614);
    const near = rec('TX_ELP_013', 'IH10 @ YARBROUGH 30', 31.8175, -106.404614);
    const nearer = rec('TX_ELP_012', 'IH10 @ YARBROUGH 29', 31.81741, -106.404614);
    expect(joinMapLargeCodes([camera], [near, nearer])[0].stream_code).toBe('TX_ELP_012');
    // Two records at the exact same point: the name decides.
    const other = rec('TX_ELP_099', 'US-62/180-Montana @ Saul Kleinfeld', 31.817401, -106.404614);
    const twin = rec('TX_ELP_012', 'IH10 @ YARBROUGH 29', 31.817401, -106.404614);
    expect(joinMapLargeCodes([camera], [other, twin])[0].stream_code).toBe('TX_ELP_012');
  });
  it('assigns one record to one camera only — the nearer camera wins it', () => {
    const nearCam = cam('IH-10 @ Yarbrough', 31.817401, -106.404614);
    const otherCam = cam('IH-10 @ Yarbrough EB', 31.818401, -106.404614); // ~111 m away
    const record = rec('TX_ELP_012', 'IH10 @ YARBROUGH 29', 31.817401, -106.404614);
    const joined = joinMapLargeCodes([nearCam, otherCam], [record]);
    expect(joined[0].stream_code).toBe('TX_ELP_012');
    expect(joined[1].stream_code).toBeUndefined();
  });
  it('returns the input untouched for an empty table', () => {
    const cameras = [cam('IH-10 @ Yarbrough', 31.817401, -106.404614)];
    expect(joinMapLargeCodes(cameras, [])).toBe(cameras);
  });
});

describe('fetchMapLargeTable', () => {
  it('walks the table in pages and merges them', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const request = JSON.parse(new URL(url).searchParams.get('request')!);
      const start = request.query.start as number;
      if (start === 0) {
        return tableResponse(
          { name: ['TX_ELP_012'], description: ['IH10 @ YARBROUGH 29'], XY: ['POINT (-106.404614 31.817401)'] },
          501,
        );
      }
      return tableResponse(
        { name: ['TX_ELP_250'], description: ['Montana @ Saul Kleinfeld'], XY: ['POINT (-106.3 31.8)'] },
        501,
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    const table = await fetchMapLargeTable();
    expect(table.map(r => r.code).sort()).toEqual(['TX_ELP_012', 'TX_ELP_250']);
    // A totals probe, then the two pages in parallel.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
  it('fails the whole fetch when a page fails — no partial table', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const request = JSON.parse(new URL(url).searchParams.get('request')!);
      if ((request.query.start as number) === 0) {
        return tableResponse({ name: [], description: [], XY: [] }, 501);
      }
      return new Response('', { status: 503 });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchMapLargeTable()).rejects.toThrow('MapLarge HTTP 503');
  });
});

describe('mintMapLargeStreamUrl', () => {
  const STREAM = 'https://s69.us-east-1.skyvdn.com/rtplive/TX%20ELP%20012/playlist.m3u8?token=abc';
  it('returns the minted playlist URL for a code', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => tableResponse({ name: ['TX_ELP_012'], httpsurl: [STREAM] }, 1)));
    await expect(mintMapLargeStreamUrl('TX_ELP_012')).resolves.toBe(STREAM);
  });
  it('rejects a bad code without asking the upstream', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(mintMapLargeStreamUrl('TX_ELP_012;DROP')).rejects.toMatchObject({ kind: 'invalid_code' });
    await expect(mintMapLargeStreamUrl('PCMS-CCTV-915-4552')).rejects.toMatchObject({ kind: 'invalid_code' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('reports a camera with no stream as not_found, and never hands back a foreign URL', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => tableResponse({ name: ['TX_ELP_012'], httpsurl: [null] }, 1)));
    await expect(mintMapLargeStreamUrl('TX_ELP_012')).rejects.toMatchObject({ kind: 'not_found' });
    vi.stubGlobal('fetch', vi.fn(async () => tableResponse({ name: ['TX_ELP_012'], httpsurl: ['https://example.com/playlist.m3u8'] }, 1)));
    await expect(mintMapLargeStreamUrl('TX_ELP_012')).rejects.toMatchObject({ kind: 'not_found' });
  });
  it('distinguishes a timeout from an upstream failure', async () => {
    const timeout = new Error('The operation was aborted due to timeout');
    timeout.name = 'TimeoutError';
    vi.stubGlobal('fetch', vi.fn(async () => { throw timeout; }));
    await expect(mintMapLargeStreamUrl('TX_ELP_012')).rejects.toMatchObject({ kind: 'timeout' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 500 })));
    const err = await mintMapLargeStreamUrl('TX_ELP_012').catch(e => e);
    expect(err).toBeInstanceOf(MapLargeMintError);
    expect(err.kind).toBe('upstream');
  });
  it('recognises only SkyVDN playlist URLs as minted streams', () => {
    expect(isMintedStreamUrl(STREAM)).toBe(true);
    expect(isMintedStreamUrl('http://s69.us-east-1.skyvdn.com/rtplive/X/playlist.m3u8')).toBe(false);
    expect(isMintedStreamUrl('https://s69.us-east-1.skyvdn.com/rtplive/X/chunklist.m3u8')).toBe(false);
    expect(isMintedStreamUrl(null)).toBe(false);
  });
});
