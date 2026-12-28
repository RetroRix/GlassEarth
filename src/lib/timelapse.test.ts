import { describe, it, expect } from 'vitest';
import {
  TIMELAPSE_CAMERA_IDS, MAX_FRAMES_PER_CAMERA, RETENTION_MS,
  cameraSlug, framePathname, parseFramePathname, snapshotUrlFor,
  planCapture, looksLikeImage, type TimelapseFrameRef,
} from './timelapse';

const frame = (tsMs: number, hash: string): TimelapseFrameRef =>
  ({ tsMs, hash, pathname: framePathname('cam-a', tsMs, hash), url: 'https://blob.example/x' });

describe('starter set', () => {
  it('has unique blob slugs (path collisions would mix cameras)', () => {
    const slugs = TIMELAPSE_CAMERA_IDS.map(cameraSlug);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const s of slugs) expect(s).toMatch(/^[a-z0-9-]+$/);
  });
});

describe('frame pathnames', () => {
  it('round-trips timestamp and hash', () => {
    const p = framePathname('txdot-ELP-IH-10 @ TransMountain', 1798479600000, 'ab12cd34');
    expect(p).toBe('timelapse/txdot-elp-ih-10-transmountain/1798479600000-ab12cd34.jpg');
    expect(parseFramePathname(p)).toEqual({ tsMs: 1798479600000, hash: 'ab12cd34' });
  });

  it('rejects foreign pathnames', () => {
    expect(parseFramePathname('timelapse/x/readme.txt')).toBeNull();
    expect(parseFramePathname('other/1234567890-ab12cd34.jpg')).toBeNull();
  });
});

describe('snapshotUrlFor', () => {
  it('prefers the catalogue snapshot field', () => {
    expect(snapshotUrlFor({ feed_url: 'https://cam.example/a.jpg', stream_url: 'https://x/y.m3u8', stream_type: 'hls' }))
      .toBe('https://cam.example/a.jpg');
  });

  it('accepts an app-relative feed URL (our own snapshot routes / proxy)', () => {
    expect(snapshotUrlFor({ feed_url: '/api/cctv/texas/snapshot?district=ELP&id=X' }))
      .toBe('/api/cctv/texas/snapshot?district=ELP&id=X');
  });

  it('takes stream_url only when the record types it as a still', () => {
    expect(snapshotUrlFor({ stream_url: 'https://cam.example/a.jpg', stream_type: 'jpg' }))
      .toBe('https://cam.example/a.jpg');
    expect(snapshotUrlFor({ stream_url: 'https://cam.example/a.m3u8', stream_type: 'hls' })).toBeNull();
    expect(snapshotUrlFor({})).toBeNull();
  });
});

describe('planCapture', () => {
  const now = 1_800_000_000_000;

  it('stores a first frame and prunes nothing', () => {
    expect(planCapture([], 'aaaa0000', now)).toEqual({ store: true, skipReason: null, prune: [] });
  });

  it('skips a byte-identical repeat of the newest frame', () => {
    const plan = planCapture([frame(now - 600_000, 'aaaa0000')], 'aaaa0000', now);
    expect(plan.store).toBe(false);
    expect(plan.skipReason).toBe('duplicate');
  });

  it('stores when only an older frame matches (the scene came back)', () => {
    const plan = planCapture(
      [frame(now - 1_200_000, 'aaaa0000'), frame(now - 600_000, 'bbbb1111')],
      'aaaa0000', now,
    );
    expect(plan.store).toBe(true);
  });

  it('prunes frames past the 24 h window', () => {
    const old = frame(now - RETENTION_MS - 1, 'old00000');
    const fresh = frame(now - 60_000, 'new00000');
    const plan = planCapture([old, fresh], 'cccc2222', now);
    expect(plan.prune).toEqual([old.pathname]);
    expect(plan.store).toBe(true);
  });

  it('prunes down to the frame cap, oldest first', () => {
    const many = Array.from({ length: MAX_FRAMES_PER_CAMERA }, (_, i) =>
      frame(now - (MAX_FRAMES_PER_CAMERA - i) * 60_000, `h${String(i).padStart(7, '0')}`));
    const plan = planCapture(many, 'zzzz9999', now);
    expect(plan.store).toBe(true);
    expect(plan.prune).toEqual([many[0].pathname]);
  });
});

describe('looksLikeImage', () => {
  it('accepts jpeg / png magic bytes', () => {
    expect(looksLikeImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]))).toBe(true);
    expect(looksLikeImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2]))).toBe(true);
  });

  it('rejects an HTML error page served with a 200', () => {
    const html = new TextEncoder().encode('<!DOCTYPE html><html>blocked</html>');
    expect(looksLikeImage(html)).toBe(false);
    expect(looksLikeImage(new Uint8Array([1, 2]))).toBe(false);
  });
});
