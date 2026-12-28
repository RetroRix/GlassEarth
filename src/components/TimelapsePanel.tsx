'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { History, MapPin, Pause, Play, X } from 'lucide-react';

/**
 * OSIRIS — the Timelapse panel: snapshot timelapses for a starter
 * set of cameras, scrubbed over the last 24 hours.
 *
 * Honesty: frames are the camera's own snapshots, captured every
 * 10 minutes by the protected capture route into Vercel Blob. If
 * storage isn't enabled yet the panel says exactly that and shows
 * no frames at all — a timelapse is never simulated. Gaps in a
 * camera's day are the feed's gaps, and they stay visible as jumps
 * in the scrub.
 */

interface TimelapseFrame { ts: number; url: string }
interface TimelapseCamera {
  id: string; found: boolean; name: string; city: string; country: string;
  lat: number | null; lng: number | null; frames: TimelapseFrame[];
}
interface TimelapseBody { enabled: boolean; reason?: string; cameras: TimelapseCamera[] }

const PLAY_STEP_MS = 140;

function fmtFrameTime(ts: number): string {
  return new Date(ts).toLocaleString('en-US', {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

export default function TimelapsePanel({ onClose, onLocate }: {
  onClose: () => void;
  onLocate: (lat: number, lng: number, zoom: number) => void;
}) {
  const [body, setBody] = useState<TimelapseBody | null>(null);
  const [failed, setFailed] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [idx, setIdx] = useState(0);
  const [playing, setPlaying] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = () => fetch('/api/timelapse')
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((b: TimelapseBody) => {
        if (cancelled) return;
        setBody(b); setFailed(false);
        setSelectedId(prev => prev ?? b.cameras[0]?.id ?? null);
      })
      .catch(() => { if (!cancelled) setFailed(true); });
    load();
    const iv = setInterval(load, 60_000);
    return () => { cancelled = true; clearInterval(iv); };
  }, []);

  const camera = useMemo(
    () => body?.cameras.find(c => c.id === selectedId) ?? body?.cameras[0] ?? null,
    [body, selectedId],
  );
  const frames = camera?.frames ?? [];
  const clampedIdx = frames.length ? Math.min(idx, frames.length - 1) : 0;

  // Playback: advance through the stored frames, looping.
  useEffect(() => {
    if (timer.current) { clearInterval(timer.current); timer.current = null; }
    if (playing && frames.length > 1) {
      timer.current = setInterval(() => {
        setIdx(prev => (prev + 1) % frames.length);
      }, PLAY_STEP_MS);
    }
    return () => { if (timer.current) clearInterval(timer.current); };
  }, [playing, frames.length]);

  const pickCamera = (id: string) => {
    setSelectedId(id);
    setIdx(0);
    setPlaying(false);
  };

  return (
    <div className="fixed bottom-0 right-0 top-0 z-[940] flex w-[min(430px,100vw)] flex-col border-l border-white/10 bg-[#0a0a0a]/[0.98] shadow-2xl" data-testid="timelapse-panel">
      <div className="flex items-center gap-2 border-b border-white/10 px-3 py-2.5">
        <History className="h-4 w-4 text-[#4DD0E1]" />
        <span className="font-mono text-[12px] font-bold tracking-[0.25em] text-white">TIMELAPSE</span>
        <span className="hidden font-mono text-[8px] uppercase tracking-wider text-white/35 md:block">Camera snapshots · last 24 h</span>
        <button onClick={onClose} className="ml-auto rounded p-1 text-white/50 transition-colors hover:bg-white/10 hover:text-white" aria-label="Close timelapse panel">
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {body === null && !failed && (
          <div className="px-3 py-6 font-mono text-[11px] text-white/40">Loading timelapses…</div>
        )}
        {failed && body === null && (
          <div className="px-3 py-6 font-mono text-[11px] text-white/40">Timelapse data unavailable right now — try again shortly.</div>
        )}

        {body !== null && !body.enabled && (
          <div className="px-3 py-5">
            <div className="rounded border border-amber-300/25 bg-amber-400/[0.06] px-3 py-3 font-mono text-[11px] leading-relaxed text-amber-200/90">
              Snapshot storage isn&apos;t enabled yet. Timelapse frames are stored in a Vercel Blob
              store, and until one is connected to this project the capture job has nowhere to put
              them — so there is honestly nothing to play yet.
            </div>
            <div className="pt-3 font-mono text-[9px] font-bold uppercase tracking-[0.2em] text-white/35">
              Cameras in the starter set
            </div>
            {body.cameras.map(c => (
              <div key={c.id} className="flex items-baseline gap-2 border-b border-white/5 py-2">
                <span className="font-mono text-[11px] text-white/85">{c.name}</span>
                <span className="font-mono text-[9.5px] uppercase tracking-wider text-white/35">
                  {[c.city, c.country].filter(Boolean).join(' · ')}
                </span>
              </div>
            ))}
          </div>
        )}

        {body !== null && body.enabled && (
          <div className="px-3 py-3">
            <div className="flex flex-wrap gap-1">
              {body.cameras.map(c => (
                <button
                  key={c.id}
                  onClick={() => pickCamera(c.id)}
                  className={`rounded border px-2 py-1 font-mono text-[9.5px] uppercase tracking-wider transition-colors ${
                    camera?.id === c.id
                      ? 'border-[#4DD0E1]/60 bg-[#4DD0E1]/10 text-[#B2EBF2]'
                      : 'border-white/15 bg-white/[0.03] text-white/55 hover:text-white'
                  }`}
                >
                  {c.city || c.name} · {c.frames.length}
                </button>
              ))}
            </div>

            {camera && (
              <div className="pt-3">
                <div className="flex items-baseline gap-2">
                  <span className="font-mono text-[12px] font-bold text-white">{camera.name}</span>
                  {camera.lat !== null && camera.lng !== null && (
                    <button
                      onClick={() => onLocate(camera.lat!, camera.lng!, 10)}
                      className="ml-auto shrink-0 rounded p-1 text-white/50 transition-colors hover:bg-white/10 hover:text-white"
                      aria-label={`Fly to ${camera.name}`}
                      title={`Fly to ${camera.name}`}
                    >
                      <MapPin className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                <div className="font-mono text-[9.5px] uppercase tracking-wider text-white/35">
                  {[camera.city, camera.country].filter(Boolean).join(' · ')}
                </div>

                {frames.length === 0 ? (
                  <div className="mt-3 rounded border border-white/10 bg-white/[0.03] px-3 py-3 font-mono text-[10.5px] leading-relaxed text-white/45">
                    No frames captured for this camera yet. Once the capture schedule is running, a
                    new frame lands every 10 minutes and the player fills in across the day.
                  </div>
                ) : (
                  <div className="mt-3">
                    <div className="relative overflow-hidden rounded border border-white/10 bg-black">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={frames[clampedIdx].url}
                        alt={`${camera.name} — ${fmtFrameTime(frames[clampedIdx].ts)}`}
                        className="block aspect-video w-full object-cover"
                      />
                      <div className="absolute bottom-1.5 left-1.5 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[9.5px] tabular-nums text-white/85">
                        {fmtFrameTime(frames[clampedIdx].ts)}
                      </div>
                      <div className="absolute bottom-1.5 right-1.5 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[9.5px] tabular-nums text-white/85">
                        {clampedIdx + 1} / {frames.length}
                      </div>
                    </div>
                    <div className="mt-2 flex items-center gap-2">
                      <button
                        onClick={() => setPlaying(p => !p)}
                        disabled={frames.length < 2}
                        className="rounded border border-white/15 bg-white/[0.04] p-1.5 text-white/70 transition-colors hover:text-white disabled:opacity-40"
                        aria-label={playing ? 'Pause timelapse' : 'Play timelapse'}
                      >
                        {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                      </button>
                      <input
                        type="range"
                        min={0}
                        max={frames.length - 1}
                        value={clampedIdx}
                        onChange={e => { setPlaying(false); setIdx(Number(e.target.value)); }}
                        className="min-w-0 flex-1 accent-[#4DD0E1]"
                        aria-label="Scrub the last 24 hours"
                      />
                    </div>
                    <div className="mt-1 flex justify-between font-mono text-[9px] tabular-nums text-white/35">
                      <span>{fmtFrameTime(frames[0].ts)}</span>
                      <span>{fmtFrameTime(frames[frames.length - 1].ts)}</span>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="py-3 font-mono text-[9px] leading-relaxed text-white/30">
              Real snapshots from each camera&apos;s own feed, captured every 10 minutes and kept
              for 24 hours. A gap in the scrub is a gap in the feed — frames are never generated
              or backfilled.
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
