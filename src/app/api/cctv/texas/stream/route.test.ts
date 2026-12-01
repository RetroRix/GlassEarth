import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, clearTexasStreamCache } from './route';

const STREAM = 'https://s69.us-east-1.skyvdn.com/rtplive/TX%20ELP%20012/playlist.m3u8?token=abc';
const mintResponse = (httpsurl: unknown) =>
  Response.json({ success: true, data: { data: { name: ['TX_ELP_012'], httpsurl: [httpsurl] }, totals: { Records: 1 } } });

const get = (code: string) => GET(new Request(`http://localhost/api/cctv/texas/stream?code=${encodeURIComponent(code)}`));

beforeEach(() => { clearTexasStreamCache(); });
afterEach(() => { vi.unstubAllGlobals(); clearTexasStreamCache(); });

describe('Texas stream resolver route', () => {
  it('rejects anything but a table-shaped code, without asking the upstream', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    for (const bad of ['', 'TX_ELP_12X', 'tx_elp_012', 'TX_ELP_012/extra', 'PCMS-CCTV-915-4552', 'TX_ELP_012?x=1']) {
      const res = await get(bad);
      expect(res.status).toBe(400);
      expect((await res.json()).stream_url).toBeNull();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('mints a fresh URL, then serves the same mint from cache inside the token life', async () => {
    const fetchMock = vi.fn(async () => mintResponse(STREAM));
    vi.stubGlobal('fetch', fetchMock);
    const first = await get('TX_ELP_012');
    expect(first.status).toBe(200);
    expect((await first.json()).stream_url).toBe(STREAM);
    const second = await get('TX_ELP_012');
    expect(second.status).toBe(200);
    const body = await second.json();
    expect(body.stream_url).toBe(STREAM);
    expect(body.cached).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('answers an upstream failure honestly and does not re-mint on an immediate retry', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);
    const first = await get('TX_ELP_012');
    expect(first.status).toBe(502);
    expect((await first.json()).error).toBe('upstream_unavailable');
    const second = await get('TX_ELP_012');
    expect(second.status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports a camera with no stream as 404, a slow mint as 504', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => mintResponse(null)));
    const missing = await get('TX_ELP_012');
    expect(missing.status).toBe(404);
    expect((await missing.json()).error).toBe('not_found');

    clearTexasStreamCache();
    const timeout = new Error('The operation was aborted due to timeout');
    timeout.name = 'TimeoutError';
    vi.stubGlobal('fetch', vi.fn(async () => { throw timeout; }));
    const slow = await get('TX_ELP_012');
    expect(slow.status).toBe(504);
    expect((await slow.json()).error).toBe('timeout');
  });

  it('shares one mint between concurrent opens of the same camera', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fetchMock = vi.fn(async () => { await gate; return mintResponse(STREAM); });
    vi.stubGlobal('fetch', fetchMock);
    const pending = [get('TX_ELP_012'), get('TX_ELP_012'), get('TX_ELP_012')];
    release();
    const results = await Promise.all(pending);
    for (const res of results) expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
