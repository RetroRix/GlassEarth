'use client';

import { useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { X, ExternalLink, RefreshCw, MapPin, Camera, CameraOff, Maximize2, PlayCircle, Headphones } from 'lucide-react';
import Hls from 'hls.js';
import { isHostedOffPlatform, liveFeedAtSource, localEmbed, needsResolution, offPlatformView } from '@/lib/camera-feed';
import type { RadioStation } from '@/lib/stations';
import { registerVideo, showLook } from '@/lib/vision/store';
import { clearStreamDead, deriveFeedBadge, isStreamDead, LIVE_VIDEO_KINDS, markStreamDead, type BadgeMediaKind } from '@/lib/feed-badge';
import { usePlaceholder } from '@/lib/placeholder-check';
import { mintStreamUrlInBrowser } from '@/lib/maplarge-mint';
import { LOOK_MEDIA_CLASS } from '@/lib/sensor-looks';
import CameraVision, { VisionReport } from './CameraVision';
import FeedBadgeView from './FeedBadge';

interface CameraViewerProps {
  camera: any | null;
  onClose: () => void;
  onLocate?: (lat: number, lng: number) => void;
  /** The OI panel is open on the right: sit beside it, so OI Assist's conversation stays readable while it looks. */
  besideOi?: boolean;
  /** Fired once per opening when the viewer's own badge first reads LIVE VIDEO — a stream is actually playing. Opening the viewer, or opening a snapshot camera, never fires it. */
  onLiveVideo?: (camera: any) => void;
  /** Listen to this place (pipeline #15): hand a station to the page's
   *  single radio playback owner — the viewer never plays audio itself. */
  onPlayRadio?: (station: RadioStation) => void;
  /** Dead-stream reports from the playback owner (the same signal the
   *  Radio Tuner consumes). When the dead station is one this viewer
   *  started, it auto-skips to the next-nearest, naming the dead one. */
  radioFailure?: { uuid: string; at: number } | null;
}

/** Listen-to-this-place state for one camera opening (pipeline #15). */
type PlaceRadio =
  | { camId: string; phase: 'searching' }
  | { camId: string; phase: 'playing'; station: RadioStation; distanceKm: number; skipped: string[] }
  | { camId: string; phase: 'none' }
  | { camId: string; phase: 'unavailable' }
  | { camId: string; phase: 'exhausted'; lastSkipped: string };

/** One camera in a panel of its own. Several at once are a CameraWall. */
export default function CameraViewer({ camera, onClose, onLocate, besideOi = false, onLiveVideo, onPlayRadio, radioFailure }: CameraViewerProps) {
  const [fullscreen, setFullscreen] = useState(false);
  if (!camera) return null;
  return (
    <AnimatePresence>
        <motion.div
          initial={{ opacity: 0, scale: 0.95, y: 10 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.95 }}
          transition={{ duration: 0.3, type: "spring", bounce: 0 }}
          className={`fixed z-[500] ${
            fullscreen
              ? 'inset-2 md:inset-4'
              : `bottom-[70px] left-2 right-2 md:bottom-6 ${besideOi ? 'md:right-[500px]' : 'md:right-6'} md:left-auto md:w-[480px]`
          }`}
        >
          <CameraCard camera={camera} onClose={onClose} onLocate={onLocate} fullscreen={fullscreen} onFullscreen={() => setFullscreen(f => !f)} onLiveVideo={onLiveVideo} onPlayRadio={onPlayRadio} radioFailure={radioFailure} />
        </motion.div>
    </AnimatePresence>
  );
}

export interface CameraCardProps {
  /** A camera as the map gives it: the same record the viewer takes. */
  camera: NonNullable<CameraViewerProps['camera']>;
  onClose: () => void;
  onLocate?: (lat: number, lng: number) => void;
  fullscreen: boolean;
  onFullscreen?: () => void;
  /** A tile on the camera wall: its place there, shown on its header and its marker, and word of when its picture is up. */
  tile?: { slot: number; onReady?: (ready: boolean) => void };
  onLiveVideo?: CameraViewerProps['onLiveVideo'];
  onPlayRadio?: CameraViewerProps['onPlayRadio'];
  radioFailure?: CameraViewerProps['radioFailure'];
}

/** A camera: its picture, its analysis, and its controls. Positioned by whoever holds it. */
export function CameraCard({ camera, onClose, onLocate, fullscreen, onFullscreen, tile, onLiveVideo, onPlayRadio, radioFailure }: CameraCardProps) {
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  /* Which camera degraded to its snapshot. Keyed by id, so a new camera
     starts clean by construction — no reset effect needed. */
  const [degradedFor, setDegradedFor] = useState<string | null>(null);
  /* First frame decoded (video) and when the frame on screen arrived
     (snapshot) — keyed the same way, so a new camera starts clean too. */
  const [videoReadyFor, setVideoReadyFor] = useState<string | null>(null);
  const [frameAtFor, setFrameAtFor] = useState<{ id: string; at: number } | null>(null);
  /* A stream that died on another surface this session starts degraded:
     the viewer opens on the snapshot, wearing STILL, instead of
     re-attempting a stream that just failed. */
  const registryDead = camera ? isStreamDead(camera.id) : false;
  const degraded = Boolean(camera && (degradedFor === camera.id || (registryDead && camera.feed_url)));
  const videoReady = Boolean(camera && videoReadyFor === camera.id);
  const frameAt = camera && frameAtFor && frameAtFor.id === camera.id ? frameAtFor.at : null;
  const [retryCount, setRetryCount] = useState(0);
  const [currentTime, setCurrentTime] = useState<string>('');

  useEffect(() => {
    const iv = setInterval(() => {
      const now = new Date();
      setCurrentTime(now.toISOString().split('T')[1].slice(0, 8) + 'Z');
    }, 1000);
    return () => clearInterval(iv);
  }, []);

  /* ── Listen to this place (pipeline #15) ──
     Pair this camera with its local radio: the route ranks Radio Browser's
     coordinate-bearing stations by real distance; playback goes through
     the page's single audio owner (onPlayRadio), never a private element
     here. A station the owner reports dead is named and skipped to the
     next-nearest, the way the Radio Tuner skips dead dial stops. */
  const [placeRadio, setPlaceRadio] = useState<PlaceRadio | null>(null);
  const placeCandidatesRef = useRef<{ camId: string; list: { station: RadioStation; distanceKm: number }[]; index: number } | null>(null);
  const PLACE_RADIO_MAX_KM = 250;

  const startPlaceRadio = async () => {
    if (!camera || !onPlayRadio || camera.lat == null || camera.lng == null) return;
    const camId = String(camera.id);
    setPlaceRadio({ camId, phase: 'searching' });
    try {
      const res = await fetch(`/api/stations/radio?mode=near&lat=${camera.lat}&lng=${camera.lng}&limit=8`, { signal: AbortSignal.timeout(20_000) });
      const data = res.ok ? await res.json() : null;
      const list = (Array.isArray(data?.stations) ? data.stations : [])
        .map((st: RadioStation & { distanceKm?: number }) => ({ station: st, distanceKm: typeof st.distanceKm === 'number' ? st.distanceKm : Number.POSITIVE_INFINITY }))
        .filter((n: { distanceKm: number }) => n.distanceKm <= PLACE_RADIO_MAX_KM);
      if (!list.length) {
        placeCandidatesRef.current = null;
        setPlaceRadio({ camId, phase: 'none' });
        return;
      }
      placeCandidatesRef.current = { camId, list, index: 0 };
      setPlaceRadio({ camId, phase: 'playing', station: list[0].station, distanceKm: list[0].distanceKm, skipped: [] });
      onPlayRadio(list[0].station);
    } catch {
      setPlaceRadio({ camId, phase: 'unavailable' });
    }
  };

  /* Auto-skip: reacts only to the failure of the exact station this viewer
     started, for the camera currently open. */
  useEffect(() => {
    if (!radioFailure || !onPlayRadio || !camera) return;
    const active = placeCandidatesRef.current;
    if (!active || active.camId !== String(camera.id)) return;
    const current = active.list[active.index];
    if (!current || current.station.uuid !== radioFailure.uuid) return;
    const skippedName = current.station.name;
    const nextIndex = active.index + 1;
    if (nextIndex >= active.list.length) {
      placeCandidatesRef.current = null;
      setPlaceRadio({ camId: active.camId, phase: 'exhausted', lastSkipped: skippedName });
      return;
    }
    active.index = nextIndex;
    const next = active.list[nextIndex];
    setPlaceRadio(prev => ({
      camId: active.camId, phase: 'playing', station: next.station, distanceKm: next.distanceKm,
      skipped: [...(prev && prev.camId === active.camId && prev.phase === 'playing' ? prev.skipped : []), skippedName],
    }));
    onPlayRadio(next.station);
  }, [radioFailure, camera, onPlayRadio]);

  const placeRadioView = placeRadio && camera && placeRadio.camId === String(camera.id) ? placeRadio : null;

  const camId = camera ? `CAM-${Math.abs(camera.lat * 10000).toFixed(0).padStart(4, '0').slice(-4)}-${Math.abs(camera.lng * 10000).toFixed(0).padStart(4, '0').slice(-4)}` : 'UNKNOWN';

  
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);

  const externalFeedUrl = camera?.external_url || camera?.feed_url;
  const hostedOffPlatform = isHostedOffPlatform(camera);

  /**
   * A SkylineWebcams page is usually a wrapper around a public YouTube
   * livestream published by the camera's actual operator, so it can play here
   * rather than sending the viewer off-platform. Resolved live rather than
   * baked into the camera data: a livestream that restarts comes back under a
   * new video id, and a baked id would work until it silently didn't.
   *
   * The answer is stored against the URL it belongs to. Keying it that way is
   * what makes switching cameras safe: a reply that arrives late carries the
   * previous key, so it is simply not read rather than painting the last
   * camera's stream into the current one. It also means neither `resolving`
   * nor the reset needs to be written back into state — both fall out of the
   * key comparison at render.
   */
  // A link that already names the video needs no lookup at all.
  const directEmbed = localEmbed(camera);
  // Snapshot cameras are checked too, in the background: the picture shows
  // immediately and is withdrawn only if the source says the camera is gone.
  const resolveKey: string | null =
    (needsResolution(camera) ? camera.external_url : null) ?? liveFeedAtSource(camera);
  const [resolution, setResolution] = useState<{ key: string; embed: string | null; offline: boolean; kind?: string } | null>(null);
  const resolvedEmbed = directEmbed ?? (resolution && resolution.key === resolveKey ? resolution.embed : null);
  const resolving = Boolean(resolveKey) && resolution?.key !== resolveKey;
  const offline = resolution?.key === resolveKey && resolution.offline;
  const gone = resolution?.key === resolveKey && resolution.kind === 'missing';

  // Live video exists at the source but cannot be replayed here, so offer the
  // way through to it and stop calling the still image a live feed.
  const watchLiveUrl = liveFeedAtSource(camera);

  useEffect(() => {
    if (!resolveKey) return;
    let live = true;
    fetch(`/api/cctv/resolve?url=${encodeURIComponent(resolveKey)}`)
      .then(r => r.json())
      .then(d => { if (live) setResolution({ key: resolveKey, embed: d?.embeddable ? d.embedUrl : null, offline: d?.kind === 'offline' || d?.kind === 'missing', kind: d?.kind }); })
      // A resolver failure is not a broken camera — it falls back to the link.
      .catch(() => { if (live) setResolution({ key: resolveKey, embed: null, offline: false }); });
    return () => { live = false; };
  }, [resolveKey]);

  /**
   * Texas live video: the catalogue carries only the camera's MapLarge
   * code, because the stream URL it resolves to carries a 10-minute
   * token. The snapshot is already on screen while the mint runs; when
   * the URL lands the picture swaps to live HLS, and on any failure —
   * a slow mint, a missing stream — nothing changes at all and the
   * camera stays the honest LIVE STILL it opened as. Keyed by camera
   * id like the other per-opening state, and attempted once per opening:
   * a mint that failed is not retried until the camera is reopened.
   * A camera whose stream already died this session starts degraded,
   * so it is not resolved again either.
   *
   * The mint runs IN THIS BROWSER first (the way DriveTexas itself
   * does it): the SkyVDN token is bound to the network identity that
   * mints / first plays it, so a URL minted by our server answers 401
   * to the visitor — measured on production 2026-12-01, when exactly
   * that failure left Texas cameras on their stills (or on a black
   * tile) in a rendered check. The server resolver remains as the
   * fallback for visitors whose network blocks MapLarge directly; its
   * URL still plays when the visitor is its first player.
   */
  const txCode: string | null = !degraded && camera?.stream_code && (camera.stream_type || 'jpg') === 'jpg'
    ? String(camera.stream_code)
    : null;
  const [txStream, setTxStream] = useState<{ id: string; url: string } | null>(null);
  const [txFailedFor, setTxFailedFor] = useState<string | null>(null);
  const txStreamUrl = txStream && camera && txStream.id === String(camera.id) ? txStream.url : undefined;

  useEffect(() => {
    if (!txCode || !camera) return;
    const camId = String(camera.id);
    if (txStream?.id === camId || txFailedFor === camId) return;
    let live = true;
    (async () => {
      try {
        const url = await mintStreamUrlInBrowser(txCode);
        if (live) setTxStream({ id: camId, url });
        return;
      } catch { /* fall through to the server resolver */ }
      try {
        const r = await fetch(`/api/cctv/texas/stream?code=${encodeURIComponent(txCode)}`, { signal: AbortSignal.timeout(70_000) });
        const d = r.ok ? await r.json() : null;
        if (!live) return;
        if (typeof d?.stream_url === 'string' && d.stream_url) setTxStream({ id: camId, url: d.stream_url });
        else setTxFailedFor(camId);
      } catch {
        if (live) setTxFailedFor(camId);
      }
    })();
    return () => { live = false; };
  }, [txCode, camera, txStream, txFailedFor]);

  /* Swap watchdog: a minted stream that never produces a frame must
     not sit on a black tile. hls.js retries some failures (a refused
     playlist among them) without ever calling them fatal, so the
     fatal-error degrade below cannot be the only way back. If no
     video frame has arrived 20 s after the swap, the stream is dead
     for this session and the camera returns to its snapshot wearing
     LIVE STILL — the picture it can honestly show. */
  useEffect(() => {
    if (!camera || !txStreamUrl || videoReady) return;
    const camId = camera.id;
    const timer = setTimeout(() => {
      markStreamDead(camId);
      setDegradedFor(camId);
    }, 20_000);
    return () => clearTimeout(timer);
  }, [camera, txStreamUrl, videoReady]);

  const streamType = degraded ? 'jpg' : resolvedEmbed ? 'iframe' : txStreamUrl ? 'hls' : (camera?.stream_type || 'jpg');
  const streamUrl: string | undefined = resolvedEmbed || txStreamUrl || camera?.stream_url;
  const view = offPlatformView({ hostedOffPlatform, resolving, resolvedEmbed, offline });
  const externalOnly = view !== 'inline';

  /* The honest badge: LIVE VIDEO only while a stream is actually playing,
     LIVE STILL with the frame's age otherwise. A snapshot camera whose live
     video lives at the operator's page (watchLiveUrl) still wears STILL —
     the picture on screen here is a snapshot, and the WATCH LIVE button
     is what says the video exists elsewhere. */
  /* A snapshot on screen can be an agency placeholder instead of a frame -
     the check runs only once a snapshot frame has arrived. */
  const snapshotShown = !externalOnly && streamType === 'jpg' && frameAt !== null && !error;
  const placeholder = usePlaceholder(camera?.feed_url ?? null, snapshotShown);
  /* While a Texas swap buffers, the picture on screen is still the
     snapshot — so the badge keeps describing it as one, and only calls
     it video once a video frame exists. */
  const badgeMediaKind = (resolvedEmbed ? 'iframe' : txStreamUrl && !videoReady ? 'jpg' : streamType) as BadgeMediaKind;
  const viewerBadge = !camera ? null : deriveFeedBadge({
    mediaKind: badgeMediaKind,
    /* A moving kind is playing only when the video itself has produced
       a frame — a Texas camera that showed its snapshot before the swap
       must not wear LIVE VIDEO off the snapshot's arrival time. A still
       kind plays by its frame arriving, as before. */
    state: degraded ? 'degraded'
      : (LIVE_VIDEO_KINDS.has(badgeMediaKind) ? videoReady : frameAt !== null) ? 'playing' : 'not-ready',
    hasSnapshot: Boolean(camera.feed_url),
    placeholder,
  });

  /* Report a genuinely playing stream once per camera opening. Closing
     the viewer clears the mark, so reopening the same camera can report
     it again; a camera whose badge never reaches LIVE VIDEO (a still, a
     placeholder, an external-only feed) never reports at all. */
  const liveVideoNotifiedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!camera) {
      liveVideoNotifiedFor.current = null;
      return;
    }
    if (viewerBadge?.kind !== 'live-video' || error) return;
    const key = String(camera.id);
    if (liveVideoNotifiedFor.current === key) return;
    liveVideoNotifiedFor.current = key;
    onLiveVideo?.(camera);
  }, [camera, viewerBadge?.kind, error, onLiveVideo]);

  useEffect(() => {
    if (!camera) return;
    setLoading(true);
    setError(false);
    /* A Texas swap keeps its snapshot: it stays on screen under the
       buffering video until the first video frame replaces it. */
    if (!txStreamUrl) setImageUrl(null);

    // Cleanup previous HLS instance
    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    if (externalOnly) {
      setLoading(false);
      return;
    }

    if (streamType === 'hls' && streamUrl) {
      if (Hls.isSupported() && videoRef.current) {
        const hls = new Hls({ enableWorker: false });
        hlsRef.current = hls;
        hls.loadSource(streamUrl);
        hls.attachMedia(videoRef.current);
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          setLoading(false);
          videoRef.current?.play().catch(() => {});
        });
        hls.on(Hls.Events.ERROR, (event, data) => {
          /* A dead stream degrades to the snapshot when one exists — a stale
             Caltrans stream name still shows a picture. Only a camera with
             nothing to fall back to gets the FEED UNAVAILABLE card. */
          if (data.fatal) { markStreamDead(camera.id); if (camera.feed_url) setDegradedFor(camera.id); else setError(true); }
        });
      } else if (videoRef.current?.canPlayType('application/vnd.apple.mpegurl')) {
        videoRef.current.src = streamUrl;
        videoRef.current.addEventListener('loadedmetadata', () => {
          setLoading(false);
          videoRef.current?.play().catch(() => {});
        });
      }
      return;
    }

    if (streamType === 'mjpeg' && camera.stream_url) {
      setLoading(false);
      return;
    }

    if ((streamType === 'iframe' || streamType === 'mp4') && streamUrl) {
      setLoading(false);
      return;
    }

    // JPG fallback
    const targetUrl = camera.feed_url || camera.stream_url;
    if (targetUrl) {
      const url = targetUrl.includes('?') ? `${targetUrl}&_t=${Date.now()}` : `${targetUrl}?_t=${Date.now()}`;
      setImageUrl(url);
    } else {
      setError(true);
      setLoading(false);
    }
  }, [camera, streamType, streamUrl, externalOnly, retryCount]);

  // Auto-refresh for JPGs
  useEffect(() => {
    if (streamType !== 'jpg' || (!camera?.feed_url && !camera?.stream_url)) return;
    const targetUrl = camera.feed_url || camera.stream_url;
    if (!targetUrl) return;

    const iv = setInterval(() => {
      const url = targetUrl.includes('?') ? `${targetUrl}&_t=${Date.now()}` : `${targetUrl}?_t=${Date.now()}`;
      setImageUrl(url);
    }, 5000); // 5s refresh for JPG
    return () => clearInterval(iv);
  }, [camera, streamType]);

  // The detector reads a stream camera's frames from the <video> playing it.
  const cameraId: string | undefined = camera?.id;
  useEffect(() => {
    if (!cameraId || streamType !== 'hls') return;
    registerVideo(cameraId, videoRef.current);
    return () => registerVideo(cameraId, null);
    // A retry after an error mounts a new <video>: register that one.
  }, [cameraId, streamType, error, retryCount]);

  // A look belongs to the camera on screen: while any viewer shows it the look
  // lasts; once none does, it is stopped (see vision/store's showLook).
  useEffect(() => (cameraId ? showLook(cameraId) : undefined), [cameraId]);

  // The wall offers Analyze All for the tiles whose picture is up.
  const ready = !loading && !error && !externalOnly;
  const onReady = tile?.onReady;
  useEffect(() => { onReady?.(ready); }, [onReady, ready]);

  const refresh = () => {
    const targetUrl = camera.feed_url || camera.stream_url;
    if (targetUrl) {
      const url = targetUrl.includes('?') ? `${targetUrl}&_t=${Date.now()}` : `${targetUrl}?_t=${Date.now()}`;
      setImageUrl(url);
    }
  };

  return (
          <div className={tile
              ? 'relative overflow-hidden h-full min-h-0 flex flex-col bg-black border border-white/10'
              : 'overflow-hidden h-full flex flex-col bg-black/85 backdrop-blur-xl border border-[var(--border-primary)]'}
            style={tile ? undefined : { boxShadow: '0 20px 50px rgba(0,0,0,0.9), inset 0 0 30px rgba(0,0,0,0.8)' }}>
            
            {/* Tactical Grid Overlay on background */}
            <div className="absolute inset-0 pointer-events-none opacity-20" style={{
              backgroundImage: 'linear-gradient(var(--border-secondary) 1px, transparent 1px), linear-gradient(90deg, var(--border-secondary) 1px, transparent 1px)',
              backgroundSize: '20px 20px'
            }} />

            {tile ? (
              /* A tile's header: its number on the wall, the camera, and its own controls. */
              <div className="flex items-center gap-2 px-2 py-1.5 border-b border-[var(--border-primary)] bg-black/60 relative z-10">
                <span className="flex-shrink-0 min-w-4 h-4 px-1 flex items-center justify-center text-[9px] font-mono font-bold text-black bg-[var(--gold-primary)]">{tile.slot}</span>
                <div className="min-w-0 flex-1">
                  <h3 className="text-[10px] font-mono font-bold tracking-widest truncate text-white uppercase" title={camera.name}>{camera.name}</h3>
                  <p className="text-[8px] font-mono text-[var(--gold-primary)] uppercase tracking-wider opacity-80 truncate">{[camera.city, camera.country].filter(Boolean).join(', ')}{camera.source ? ` • ${camera.source}` : ''}</p>
                </div>
                <div className="flex items-center gap-1 flex-shrink-0">
                  {streamType === 'jpg' && (
                    <button onClick={refresh} className="p-1 rounded-sm bg-white/5 border border-white/10 hover:bg-[var(--gold-primary)]/20 hover:border-[var(--gold-primary)] transition-all" title="Refresh feed">
                      <RefreshCw className="w-2.5 h-2.5 text-[var(--text-secondary)]" />
                    </button>
                  )}
                  {camera.lat && camera.lng && (
                    <button onClick={() => onLocate?.(camera.lat, camera.lng)} className="p-1 rounded-sm bg-white/5 border border-white/10 hover:bg-[var(--gold-primary)]/20 hover:border-[var(--gold-primary)] transition-all" title="Fly to location">
                      <MapPin className="w-2.5 h-2.5 text-[var(--text-secondary)]" />
                    </button>
                  )}
                  <button onClick={onClose} aria-label={`Close ${camera.name ?? 'camera'}`} className="p-1 rounded-sm bg-red-900/30 border border-red-500/30 hover:bg-red-500/30 hover:border-red-500 transition-all" title="Close this camera">
                    <X className="w-2.5 h-2.5 text-red-400" />
                  </button>
                </div>
              </div>
            ) : (
            /* Tactical Header */
            <div className="flex flex-col border-b border-[var(--border-primary)] bg-black/60 relative z-10">
              {/* Top Meta Bar */}
              <div className="flex items-center justify-between px-3 py-1 border-b border-white/5 text-[9px] font-mono tracking-[0.2em] text-[var(--text-muted)] bg-[var(--hover-accent)]">
                <div className="flex items-center gap-3">
                  <span className="text-[var(--gold-primary)] font-bold">{camId}</span>
                  <span>{camera.lat?.toFixed(4)}, {camera.lng?.toFixed(4)}</span>
                </div>
                <div className="flex items-center gap-3">
                  <span>{currentTime}</span>
                  <span className="text-[var(--gold-primary)]">SECURE UPLINK</span>
                </div>
              </div>

              {/* Main Title Bar */}
              <div className="flex items-center justify-between px-3 md:px-4 py-2 md:py-3">
                <div className="flex items-center gap-3 flex-1 min-w-0">
                  <div className="relative flex items-center justify-center w-6 h-6 border border-[var(--gold-primary)] bg-[var(--gold-primary)]/10 rounded-sm">
                    <Camera className="w-3.5 h-3.5 text-[var(--gold-primary)]" />
                    <div className="absolute top-0 left-0 w-1 h-1 border-t border-l border-[var(--gold-primary)]" />
                    <div className="absolute bottom-0 right-0 w-1 h-1 border-b border-r border-[var(--gold-primary)]" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <h3 className="text-[11px] md:text-[12px] font-mono font-bold tracking-widest truncate text-white uppercase" style={{ textShadow: '0 0 10px rgba(255,255,255,0.3)' }}>{camera.name}</h3>
                    <p className="text-[9px] md:text-[9px] font-mono text-[var(--gold-primary)] uppercase tracking-wider opacity-80">{camera.city}, {camera.country} • SOURCE: {camera.source}</p>
                  </div>
                </div>
                
                {/* Controls */}
                <div className="flex items-center gap-1 flex-shrink-0 ml-3">
                  {streamType === 'jpg' && (
                    <button 
                      onClick={() => {
                        const targetUrl = camera.feed_url || camera.stream_url;
                        if (targetUrl) {
                          const url = targetUrl.includes('?') ? `${targetUrl}&_t=${Date.now()}` : `${targetUrl}?_t=${Date.now()}`;
                          setImageUrl(url);
                        }
                      }} 
                      className="p-1.5 rounded-sm bg-white/5 border border-white/10 hover:bg-[var(--gold-primary)]/20 hover:border-[var(--gold-primary)] transition-all" title="Refresh feed"
                    >
                      <RefreshCw className="w-3 h-3 text-[var(--text-secondary)] hover:text-[var(--gold-primary)]" />
                    </button>
                  )}
                  {camera.lat && camera.lng && (
                    <button onClick={() => onLocate?.(camera.lat, camera.lng)} className="p-1.5 rounded-sm bg-white/5 border border-white/10 hover:bg-[var(--gold-primary)]/20 hover:border-[var(--gold-primary)] transition-all" title="Fly to location">
                      <MapPin className="w-3 h-3 text-[var(--text-secondary)] hover:text-[var(--gold-primary)]" />
                    </button>
                  )}
                  <button onClick={onFullscreen} className="hidden md:block p-1.5 rounded-sm bg-white/5 border border-white/10 hover:bg-[var(--text-primary)]/20 hover:border-[var(--text-primary)] transition-all" title="Toggle fullscreen">
                    <Maximize2 className="w-3 h-3 text-[var(--text-secondary)] hover:text-[var(--text-primary)]" />
                  </button>
                  <button onClick={onClose} className="p-1.5 rounded-sm bg-red-900/30 border border-red-500/30 hover:bg-red-500/30 hover:border-red-500 transition-all ml-2">
                    <X className="w-4 h-4 md:w-3 md:h-3 text-red-400 hover:text-red-200" />
                  </button>
                </div>
              </div>
            </div>
            )}

          {/* Camera Feed */}
          <div className={`relative bg-[#020202] ${fullscreen ? 'flex-1 min-h-0 overflow-hidden' : tile ? 'aspect-video' : 'aspect-video max-h-[35vh] md:max-h-none'}`}>
            {/* Tactical CRT Overlay */}
            <div className="absolute inset-0 pointer-events-none z-20" style={{
              backgroundImage: 'repeating-linear-gradient(0deg, transparent, transparent 1px, rgba(255,255,255,0.02) 2px, rgba(255,255,255,0.02) 2px)',
              backgroundSize: '100% 4px',
            }} />
            <div className="absolute inset-0 pointer-events-none z-20 shadow-[inset_0_0_50px_rgba(0,0,0,0.8)]" />

            {loading && !error && !externalOnly && !(txStreamUrl && imageUrl) && (
              <div className="absolute inset-0 flex items-center justify-center bg-black/90 z-30 backdrop-blur-sm">
                <div className="text-center">
                  <div className="w-6 h-6 border-2 border-t-transparent rounded-full animate-spin mx-auto mb-3" style={{ borderColor: 'var(--gold-dim)', borderTopColor: 'transparent' }} />
                  <span className="text-[10px] font-mono tracking-[0.25em]" style={{ color: 'var(--gold-primary)' }}>DECRYPTING FEED...</span>
                </div>
              </div>
            )}

            {view === 'resolving' ? (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/90 z-30 backdrop-blur-sm p-4 text-center">
                <div className="w-6 h-6 border-2 border-t-transparent rounded-full animate-spin mb-3" style={{ borderColor: 'var(--gold-dim)', borderTopColor: 'transparent' }} />
                <p className="text-[11px] font-mono uppercase tracking-widest" style={{ color: 'var(--gold-primary)' }}>ACQUIRING UPLINK</p>
                <p className="text-[9px] font-mono text-[var(--text-muted)] mt-2 uppercase">Locating a direct feed</p>
              </div>
            ) : view === 'offline' ? (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/90 z-30 backdrop-blur-sm p-4 text-center">
                <CameraOff className="w-6 h-6 mb-3 opacity-50 text-[var(--text-muted)]" />
                <p className="text-[11px] font-mono uppercase tracking-widest text-[var(--text-secondary)]">{gone ? 'CAMERA WITHDRAWN' : 'CAMERA OFFLINE'}</p>
                <p className="text-[9px] font-mono text-[var(--text-muted)] mt-2 max-w-[80%] uppercase">{gone ? 'No longer published at source' : 'The operator has this feed off air'}</p>
                {/* No ACCESS TERMINAL button: the page it would open is either
                    showing the same 'offline' banner we just read, or a 404. */}
              </div>
            ) : view === 'external' ? (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/90 z-30 backdrop-blur-sm p-4 text-center">
                <ExternalLink className="w-6 h-6 mb-3 opacity-50" style={{ color: 'var(--gold-primary)' }} />
                <p className="text-[11px] font-mono uppercase tracking-widest" style={{ color: 'var(--gold-primary)' }}>SECURE FEED ENCRYPTED</p>
                <p className="text-[9px] font-mono text-[var(--text-muted)] mt-2 max-w-[80%] uppercase">This feed requires external clearance</p>
                <a 
                  href={externalFeedUrl} 
                  target="_blank" 
                  rel="noopener noreferrer"
                  className="mt-4 px-4 py-2 rounded text-[10px] font-mono font-bold tracking-widest transition-all hover:bg-white/10"
                  style={{ border: '1px solid var(--border-primary)', color: 'var(--gold-primary)' }}
                >
                  ACCESS TERMINAL
                </a>
              </div>
            ) : error ? (
              <div className="absolute inset-0 flex items-center justify-center bg-black/90">
                <div className="text-center">
                  <div className="w-8 h-8 rounded-full bg-red-500/20 flex items-center justify-center mb-2 mx-auto"><Camera className="w-4 h-4 text-red-400" /></div>
                  <span className="text-[10px] font-mono text-red-400 tracking-widest block mb-1">FEED UNAVAILABLE</span>
                  <span className="text-[9px] font-mono text-[var(--text-muted)]">Camera may be offline or restricted</span>
                  <button onClick={() => { setError(false); setDegradedFor(null); if (camera) clearStreamDead(camera.id); setRetryCount(c => c + 1); }} className="block mx-auto mt-3 px-3 py-1 text-[9px] font-mono text-[#7E57C2] border border-[#7E57C2]/30 rounded hover:bg-[#7E57C2]/10 transition-colors tracking-wider">
                    RETRY
                  </button>
                </div>
              </div>
            ) : streamType === 'hls' ? (
              <video
                ref={videoRef}
                className={`w-full h-full ${LOOK_MEDIA_CLASS} ${fullscreen ? 'object-contain' : 'object-cover'}`}
                autoPlay
                muted
                playsInline
                onLoadedData={() => camera && setVideoReadyFor(camera.id)}
                onError={() => { if (camera) markStreamDead(camera.id); if (camera?.feed_url) setDegradedFor(camera.id); else setError(true); }}
              />
            ) : streamType === 'mjpeg' && camera.stream_url ? (
              <img
                src={camera.stream_url}
                alt={camera.name}
                className={`w-full h-full ${LOOK_MEDIA_CLASS} ${fullscreen ? 'object-contain' : 'object-cover'}`}
                onLoad={() => { setLoading(false); if (camera) setVideoReadyFor(camera.id); }}
                onError={() => { if (camera?.feed_url) { markStreamDead(camera.id); setDegradedFor(camera.id); } else { setLoading(false); setError(true); } }}
              />
            ) : streamType === 'mp4' && camera.stream_url ? (
              <video
                src={camera.stream_url}
                className={`w-full h-full ${LOOK_MEDIA_CLASS} ${fullscreen ? 'object-contain' : 'object-cover'}`}
                autoPlay
                muted
                playsInline
                loop
                onLoadedData={() => camera && setVideoReadyFor(camera.id)}
                onError={() => { if (camera?.feed_url) { markStreamDead(camera.id); setDegradedFor(camera.id); } else setError(true); }}
              />
            ) : streamType === 'iframe' && streamUrl ? (
              <iframe
                src={streamUrl}
                className={`w-full h-full border-0 ${LOOK_MEDIA_CLASS}`}
                allow="autoplay; fullscreen"
                allowFullScreen
                onLoad={() => camera && setVideoReadyFor(camera.id)}
              />
            ) : imageUrl ? (
              <img
                src={imageUrl}
                alt={camera.name}
                className={`w-full h-full ${LOOK_MEDIA_CLASS} ${fullscreen ? 'object-contain' : 'object-cover'}`}
                onLoad={() => { setLoading(false); if (camera) setFrameAtFor({ id: camera.id, at: Date.now() }); }}
                onError={() => { setLoading(false); setError(true); }}
              />
            ) : null}

            {/* A Texas camera mid-swap: its last snapshot stays up while the
                minted stream buffers underneath, and lifts the moment the
                video produces a frame — no black tile, no spinner. */}
            {streamType === 'hls' && txStreamUrl && !videoReady && imageUrl && (
              <img
                src={imageUrl}
                alt=""
                aria-hidden
                className={`absolute inset-0 w-full h-full z-[15] ${LOOK_MEDIA_CLASS} ${fullscreen ? 'object-contain' : 'object-cover'}`}
              />
            )}

            {/* Built-in analysis: counted on the reader's device, and what OI Assist sees. */}
            <CameraVision camera={camera} fit={fullscreen ? 'contain' : 'cover'} ready={ready} />

            {/* The honest badge, in place of the old indicator — which called
                every snapshot 'LIVE SAT-LINK' and every stream 'LIVE FEED'
                whether it was playing or not. LIVE VIDEO only once a stream
                has produced a frame; LIVE STILL with the frame's age once
                a snapshot has. */}
            {viewerBadge && !error && view === 'inline' && (
              <div className="absolute left-3 top-3 z-30">
                <FeedBadgeView badge={viewerBadge} frameAt={frameAt} size="md" />
              </div>
            )}

            {/* Live video is on the operator's own page; this is the way to it. */}
            {watchLiveUrl && !error && !externalOnly && (
              <a
                href={watchLiveUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="absolute bottom-3 right-3 z-30 flex items-center gap-1.5 px-3 py-1.5 rounded-sm border text-[10px] font-mono font-bold tracking-widest transition-all hover:bg-[var(--gold-primary)]/25"
                style={{ borderColor: 'var(--gold-primary)', color: 'var(--gold-primary)', background: 'rgba(0,0,0,0.75)' }}
                title="Live video is hosted by the camera operator — opens their page"
                aria-label="Watch live at the source"
              >
                {/* A tile has room for Analyze and Watch beside it, not for the words too. */}
                <PlayCircle className="w-3 h-3" />{!tile && ' WATCH LIVE'}
              </a>
            )}

            {/* Tactical Crosshairs */}
            <div className="absolute inset-0 pointer-events-none z-10 flex items-center justify-center">
              <div className="w-[80%] h-[1px] bg-white/5 absolute top-1/2 -translate-y-1/2" />
              <div className="h-[80%] w-[1px] bg-white/5 absolute left-1/2 -translate-x-1/2" />
              <div className="w-16 h-16 border border-white/10 rounded-full" />
              <div className="w-1 h-1 bg-[var(--gold-primary)]/50 absolute" />
            </div>
          </div>

          {/* What AI Analyze found, below the picture so that it covers none of it. */}
          <VisionReport camera={camera} compact={!!tile} />

          {/* Advanced Tactical Footer (the solo viewer only: a tile has no room for it) */}
          {!tile && <div className="bg-black border-t border-[var(--border-primary)] relative z-10">
            <div className="flex items-center justify-between px-3 py-1.5 border-b border-white/5">
              <div className="flex gap-4">
                <div className="flex flex-col">
                  <span className="text-[9px] text-[var(--text-muted)] font-mono tracking-widest">FEED TYPE</span>
                  <span className="text-[9px] text-white font-mono tracking-widest uppercase">
                    {view === 'offline' ? (gone ? 'WITHDRAWN' : 'OFFLINE') : watchLiveUrl ? 'SNAPSHOT' : externalOnly ? 'EXTERNAL' : resolvedEmbed ? 'YOUTUBE LIVE' : streamType}
                  </span>
                </div>
                <div className="flex flex-col border-l border-white/10 pl-4">
                  <span className="text-[9px] text-[var(--text-muted)] font-mono tracking-widest">STATUS</span>
                  {/* Nothing is being received locally for an external feed — don't claim otherwise. */}
                  <span className={`text-[9px] font-mono tracking-widest ${externalOnly ? 'text-[var(--gold-primary)]' : 'text-[var(--alert-green)]'}`}>
                    {view === 'offline' ? (gone ? 'REMOVED BY SOURCE' : 'OFF AIR AT SOURCE') : watchLiveUrl ? 'LIVE VIDEO AT SOURCE' : externalOnly ? 'HOSTED OFF-PLATFORM' : streamType === 'jpg' ? 'SNAPSHOT AT SOURCE' : 'ACTIVE / RECORDING'}
                  </span>
                </div>
              </div>
              <div className="flex gap-3">
                {/* A withdrawn camera's page is a 404 — the big button is already
                    hidden for it, and this link would lead to the same dead page. */}
                {!gone && (camera.feed_url || camera.external_url || (streamType === 'iframe' && camera.stream_url)) && (
                  <a href={camera.external_url || camera.feed_url || (streamType === 'iframe' ? camera.stream_url : undefined)} target="_blank" rel="noopener noreferrer"
                    className="flex items-center gap-1.5 px-2 py-1 bg-white/5 hover:bg-white/10 border border-white/10 transition-colors text-[9px] font-mono text-[var(--gold-primary)] tracking-widest">
                    <ExternalLink className="w-2.5 h-2.5" /> RAW FEED
                  </a>
                )}
                {onPlayRadio && camera.lat && camera.lng && (
                  <button onClick={startPlaceRadio} className="flex items-center gap-1.5 px-2 py-1 bg-white/5 hover:bg-white/10 border border-white/10 transition-colors text-[9px] font-mono text-[var(--gold-primary)] tracking-widest" title="Play this place's local radio (Radio Browser)">
                    <Headphones className="w-2.5 h-2.5" /> LISTEN TO THIS PLACE
                  </button>
                )}
                <a href={`https://www.google.com/maps/@${camera.lat},${camera.lng},17z`} target="_blank" rel="noopener noreferrer"
                  className="flex items-center gap-1.5 px-2 py-1 bg-white/5 hover:bg-white/10 border border-white/10 transition-colors text-[9px] font-mono text-[var(--cyan-primary)] tracking-widest">
                  <MapPin className="w-2.5 h-2.5" /> MAP TARGET
                </a>
              </div>
            </div>
            {placeRadioView && (
              <div className="px-3 py-1.5 border-b border-white/5 text-[9px] font-mono tracking-wider text-[var(--text-secondary)]">
                {placeRadioView.phase === 'searching' && 'FINDING THIS PLACE’S RADIO…'}
                {placeRadioView.phase === 'playing' && (
                  <>PLAYING {placeRadioView.station.name.toUpperCase()} · {placeRadioView.distanceKm < 10 ? placeRadioView.distanceKm.toFixed(1) : Math.round(placeRadioView.distanceKm)} KM FROM THIS CAMERA · VIA RADIO BROWSER{placeRadioView.skipped.length > 0 ? ` · SKIPPED DEAD: ${placeRadioView.skipped.join(', ').toUpperCase()}` : ''} — STOP FROM THE RADIO BAR</>
                )}
                {placeRadioView.phase === 'none' && 'NO RADIO STATION WITH PUBLISHED COORDINATES WITHIN 250 KM OF THIS CAMERA (RADIO BROWSER’S GEO POOL)'}
                {placeRadioView.phase === 'unavailable' && 'THE RADIO DIRECTORY DIDN’T ANSWER — TRY AGAIN IN A MOMENT'}
                {placeRadioView.phase === 'exhausted' && `${placeRadioView.lastSkipped.toUpperCase()} ISN’T PLAYING EITHER — NO MORE NEARBY STATIONS TO TRY`}
              </div>
            )}
            {/* Animated data stream bar */}
            <div className="h-[2px] w-full bg-[var(--border-primary)] overflow-hidden relative">
              <div className="absolute top-0 bottom-0 left-0 bg-[var(--gold-primary)] shadow-[0_0_8px_var(--gold-primary)] w-1/3 animate-pulse" style={{ animation: 'progress-glow-slide 2s cubic-bezier(0.4, 0, 0.2, 1) infinite' }} />
            </div>
          </div>}
        </div>
  );
}
