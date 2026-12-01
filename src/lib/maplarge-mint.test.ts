import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildMapLargeMintUrl,
  extractMintedStreamUrl,
  isMintedStreamUrl,
  mintStreamUrlInBrowser,
} from './maplarge-mint';

afterEach(() => { vi.unstubAllGlobals(); });

const GOOD_URL = 'https://s69.us-east-1.skyvdn.com/rtplive/TX_ELP_012/playlist.m3u8?token=abc';

describe('buildMapLargeMintUrl', () => {
  it('builds the keyless ProcessDirect query DriveTexas makes', () => {
    const url = new URL(buildMapLargeMintUrl('TX_ELP_012'));
    expect(url.origin + url.pathname).toBe('https://dtx-e-cdn.maplarge.com/Api/ProcessDirect');
    const request = JSON.parse(url.searchParams.get('request') ?? '{}');
    expect(request.action).toBe('table/query');
    expect(request.query.table.name).toBe('appgeo/cameraPoint');
    expect(request.query.sqlselect).toEqual(['name', 'httpsurl']);
    expect(request.query.where).toEqual([{ col: 'name', test: 'Equal', value: 'TX_ELP_012' }]);
    expect(request.query.take).toBe(1);
  });
});

describe('isMintedStreamUrl', () => {
  it('accepts the SkyVDN playlist shape', () => {
    expect(isMintedStreamUrl(GOOD_URL)).toBe(true);
  });
  it('rejects anything else', () => {
    expect(isMintedStreamUrl('http://s69.us-east-1.skyvdn.com/rtplive/TX_ELP_012/playlist.m3u8')).toBe(false);
    expect(isMintedStreamUrl('https://example.com/rtplive/TX_ELP_012/playlist.m3u8')).toBe(false);
    expect(isMintedStreamUrl('https://s69.us-east-1.skyvdn.com/rtplive/TX_ELP_012/chunklist.m3u8')).toBe(false);
    expect(isMintedStreamUrl('not a url')).toBe(false);
    expect(isMintedStreamUrl(null)).toBe(false);
    expect(isMintedStreamUrl(undefined)).toBe(false);
  });
});

describe('extractMintedStreamUrl', () => {
  it('pulls the first httpsurl row out of a ProcessDirect envelope', () => {
    const data = { success: true, data: { data: { name: ['TX_ELP_012'], httpsurl: [GOOD_URL] }, totals: { Records: 1 } } };
    expect(extractMintedStreamUrl(data)).toBe(GOOD_URL);
  });
  it('returns null for failed or malformed envelopes', () => {
    expect(extractMintedStreamUrl({ success: false })).toBeNull();
    expect(extractMintedStreamUrl(null)).toBeNull();
    expect(extractMintedStreamUrl({ success: true, data: { data: {} } })).toBeNull();
    expect(extractMintedStreamUrl({ success: true, data: { data: { httpsurl: [] } } })).toBeNull();
    expect(extractMintedStreamUrl({ success: true, data: { data: { httpsurl: ['https://example.com/x/playlist.m3u8'] } } })).toBeNull();
  });
});

describe('mintStreamUrlInBrowser', () => {
  it('mints from the browser-side query', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => Response.json({
      success: true, data: { data: { name: ['TX_ELP_012'], httpsurl: [GOOD_URL] }, totals: { Records: 1 } },
    }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(mintStreamUrlInBrowser('TX_ELP_012')).resolves.toBe(GOOD_URL);
    expect(String(fetchMock.mock.calls[0][0])).toContain('dtx-e-cdn.maplarge.com');
  });
  it('rejects a bad code without fetching', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(mintStreamUrlInBrowser('PCMS-CCTV-1')).rejects.toThrow(/Not a MapLarge camera code/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('rejects on HTTP failure and on a streamless response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 503 })));
    await expect(mintStreamUrlInBrowser('TX_ELP_012')).rejects.toThrow(/HTTP 503/);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, data: { data: { httpsurl: [] } } })));
    await expect(mintStreamUrlInBrowser('TX_ELP_012')).rejects.toThrow(/no stream/);
  });
});
