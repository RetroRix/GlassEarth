'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Camera, Compass, LocateFixed, Plane, ScanEye, X } from 'lucide-react';
import {
  AR_RANGE_KM,
  deadReckonFlights,
  projectAircraft,
  rotateBasisToHeading,
  viewBasisFromOrientation,
  type ArFlightRow,
  type ArObserver,
  type ProjectedAircraft,
  type ViewBasis,
} from '@/lib/ar-sky';

/**
 * Glass Earth — AR SKY.
 *
 * Plane Finder-style augmented reality: hold the phone up, the rear
 * camera becomes the sky, and the live flight feed's aircraft are
 * pinned where they actually are — bearing and elevation computed from
 * your position by lib/ar-sky, projected through the phone's own
 * orientation sensors.
 *
 * The view is deliberately self-contained and defensive, in the app's
 * house pattern (SmartAlertsPanel reads the same feed the same way):
 * it fetches /api/flights itself on the page's own 30-second cadence,
 * asks for location, camera, and motion — each in plain language
 * (on iOS the motion prompt fires the instant Start is tapped, ahead
 * of the others, because Safari only honours that ask inside the tap
 * itself) — and every refusal lands on a readable message with
 * a way back to the map. Nothing in here can take the map down: the
 * view renders in a portal above it and every failure is local.
 *
 * Honesty rules, same as everywhere in this app: an aircraft the feed
 * reports without an altitude is never placed by guesswork (lib/ar-sky
 * skips it), and the info card shows only fields the feed actually
 * carries — a missing speed or heading is omitted, not zeroed.
 */

type Phase = 'intro' | 'starting' | 'active' | 'error';

interface OrientationEventWithPermission {
  requestPermission?: () => Promise<'granted' | 'denied'>;
}

const FEED_REFRESH_MS = 30_000; // the page's own /api/flights cadence
/* A partial payload (the route's first wave, or a sweep that came back
   with regions missing) is an interim picture: come back for the full
   one well before the 30 s cadence, and keep coming back while payloads
   stay partial. The main map does the same on its 30 s stale-refetch;
   AR Sky is a live view, so its retry is tighter. */
const PARTIAL_REFETCH_MS = 12_000;
const FLIGHT_BUCKETS = ['commercial_flights', 'private_flights', 'private_jets', 'military_flights'] as const;
const CARDINALS: { deg: number; label: string }[] = [
  { deg: 0, label: 'N' }, { deg: 45, label: 'NE' }, { deg: 90, label: 'E' }, { deg: 135, label: 'SE' },
  { deg: 180, label: 'S' }, { deg: 225, label: 'SW' }, { deg: 270, label: 'W' }, { deg: 315, label: 'NW' },
];

const wrapDeg = (deg: number) => ((deg + 540) % 360) - 180;
const fmtAltFt = (altMeters: number) => `${Math.round((altMeters * 3.28084) / 100) * 100}`.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + ' ft';
const fmtDist = (km: number) => (km < 10 ? `${km.toFixed(1)} km` : `${Math.round(km)} km`);

function flightName(f: ArFlightRow): string {
  const cs = typeof f.callsign === 'string' ? f.callsign.trim() : '';
  if (cs) return cs;
  const reg = typeof f.registration === 'string' ? f.registration.trim() : '';
  if (reg && reg !== 'N/A') return reg;
  return (f.icao24 || 'UNKNOWN').toUpperCase();
}

export default function ArSkyView({ onClose }: { onClose: () => void }) {
  const [phase, setPhase] = useState<Phase>('intro');
  const [errorMsg, setErrorMsg] = useState('');
  const [startStep, setStartStep] = useState('');
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [observer, setObserver] = useState<ArObserver | null>(null);
  const [basis, setBasis] = useState<ViewBasis | null>(null);
  const [hasOrientation, setHasOrientation] = useState(false);
  const [flights, setFlights] = useState<ArFlightRow[]>([]);
  /* When the current batch was taken in (one clock for the whole
     payload) and the clock the labels are reckoned to — the pair behind
     the dead reckoning in lib/ar-sky that glides labels between the
     30 s fetches instead of stepping them. */
  const [feedAtMs, setFeedAtMs] = useState(0);
  const [nowMs, setNowMs] = useState(0);
  const [feedState, setFeedState] = useState<'waiting' | 'live' | 'down'>('waiting');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [aspect, setAspect] = useState(1);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const watchIdRef = useRef<number | null>(null);
  const basisRef = useRef<ViewBasis | null>(null);
  const orientationSeenRef = useRef(false);
  const rafRef = useRef(0);
  const lastTickRef = useRef(0);
  const feedTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const partialTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fetchFlightsRef = useRef<() => Promise<void>>(async () => {});
  const mountedRef = useRef(true);

  /* ── Teardown: camera off, watch off, listeners off — on close and on
     unmount alike, so leaving AR Sky never leaves hardware running. ── */
  const teardown = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    if (watchIdRef.current != null && 'geolocation' in navigator) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
    if (feedTimerRef.current) { clearInterval(feedTimerRef.current); feedTimerRef.current = null; }
    if (partialTimerRef.current) { clearTimeout(partialTimerRef.current); partialTimerRef.current = null; }
    cancelAnimationFrame(rafRef.current);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; teardown(); };
  }, [teardown]);

  /* Attach the camera stream once the video element exists. */
  useEffect(() => {
    if (videoRef.current && stream && videoRef.current.srcObject !== stream) {
      videoRef.current.srcObject = stream;
      void videoRef.current.play().catch(() => { /* autoplay refusal leaves a tap-to-play frame, not an error */ });
    }
  }, [stream, phase]);

  /* Track the viewport aspect for the horizontal-FOV derivation. */
  useEffect(() => {
    const measure = () => {
      const el = rootRef.current;
      if (el && el.clientHeight > 0) setAspect(el.clientWidth / el.clientHeight);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [phase]);

  /* ── The feed: same endpoint, same 30 s cadence as the map. ── */
  const fetchFlights = useCallback(async () => {
    try {
      const res = await fetch('/api/flights', { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`flights ${res.status}`);
      const data = await res.json();
      const rows: ArFlightRow[] = [];
      for (const key of FLIGHT_BUCKETS) {
        if (Array.isArray(data?.[key])) rows.push(...data[key]);
      }
      if (!mountedRef.current) return;
      setFlights(rows);
      setFeedAtMs(Date.now());
      setFeedState('live');
      /* Partial or stale-served payload: the full sweep is still landing
         behind it. Refetch once, soon; if that answer is partial too it
         schedules its own refetch, so AR Sky keeps closing in on the
         complete picture until one arrives. A complete payload schedules
         nothing — the 30 s cadence carries on alone. */
      if (partialTimerRef.current) { clearTimeout(partialTimerRef.current); partialTimerRef.current = null; }
      if (data?.partial === true || data?.stale === true) {
        partialTimerRef.current = setTimeout(() => { void fetchFlightsRef.current(); }, PARTIAL_REFETCH_MS);
      }
    } catch {
      if (!mountedRef.current) return;
      setFeedState(prev => (prev === 'live' ? prev : 'down'));
    }
  }, []);

  /* The partial-refetch timer fires the latest fetchFlights without the
     callback having to name itself. */
  useEffect(() => { fetchFlightsRef.current = fetchFlights; }, [fetchFlights]);

  /* ── Orientation: listeners feed a ref; a rAF loop publishes state at
     frame rate only when the reading actually moved, so the label layer
     re-renders with the phone, not with the event storm. ── */
  const handleOrientation = useCallback((e: DeviceOrientationEvent) => {
    const ev = e as DeviceOrientationEvent & { webkitCompassHeading?: number };
    const screenAngle = window.screen?.orientation?.angle ?? (window as unknown as { orientation?: number }).orientation ?? 0;
    let next = viewBasisFromOrientation(e.alpha, e.beta, e.gamma, screenAngle);
    if (!next) return;
    if (typeof ev.webkitCompassHeading === 'number' && Number.isFinite(ev.webkitCompassHeading)) {
      // iOS's direct compass reading beats the Euler alpha for heading.
      next = rotateBasisToHeading(next, ev.webkitCompassHeading);
    }
    basisRef.current = next;
    if (!orientationSeenRef.current) {
      orientationSeenRef.current = true;
      if (mountedRef.current) setHasOrientation(true);
    }
  }, []);

  const start = useCallback(async () => {
    /* iOS motion permission MUST be requested synchronously inside the
       tap: Safari/WKWebView only honours DeviceOrientationEvent
       .requestPermission() while the user-gesture call stack is alive.
       After any await it resolves 'denied' WITHOUT ever showing the
       prompt — so it is invoked here, first, before a single await,
       and the promise is only read at step 3 below. Browsers without
       requestPermission need no ask and skip this entirely. */
    let motionPermission: Promise<'granted' | 'denied'> | null = null;
    if (typeof DeviceOrientationEvent !== 'undefined') {
      const doe = DeviceOrientationEvent as unknown as OrientationEventWithPermission;
      if (doe && typeof doe.requestPermission === 'function') {
        motionPermission = doe.requestPermission().catch(() => 'denied' as const);
      }
    }
    setPhase('starting');
    try {
      /* 1 — Location. Without it there is no "around you" to compute. */
      setStartStep('Finding your location…');
      if (!('geolocation' in navigator)) {
        throw new Error('This device is not sharing a location, so AR Sky cannot place aircraft around you.');
      }
      const first = await new Promise<GeolocationPosition>((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(resolve, reject, {
          enableHighAccuracy: true, timeout: 12_000, maximumAge: 5_000,
        });
      });
      if (!mountedRef.current) return;
      const applyPos = (p: GeolocationPosition) => {
        if (!mountedRef.current) return;
        setObserver({
          lat: p.coords.latitude,
          lng: p.coords.longitude,
          altMeters: typeof p.coords.altitude === 'number' && Number.isFinite(p.coords.altitude) ? p.coords.altitude : 0,
        });
      };
      applyPos(first);
      watchIdRef.current = navigator.geolocation.watchPosition(applyPos, () => { /* a lost fix keeps the last one */ }, {
        enableHighAccuracy: true, maximumAge: 5_000,
      });

      /* 2 — Camera. The sky backdrop; without it this is just a list. */
      setStartStep('Opening your camera…');
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('This browser cannot open a camera here, so AR Sky has no sky to draw on.');
      }
      let media: MediaStream;
      try {
        media = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment' }, audio: false,
        });
      } catch {
        throw new Error('Camera blocked — AR Sky needs camera access to show the sky behind the labels. Allow the camera for this site in your browser settings, then try again.');
      }
      if (!mountedRef.current) { for (const t of media.getTracks()) t.stop(); return; }
      streamRef.current = media;
      setStream(media);

      /* 3 — Motion. On iOS the ask already happened, synchronously, in
         the tap (see the top of start); here we only read its answer.
         Android and other browsers without requestPermission just start. */
      setStartStep('Asking for motion sensors…');
      if (typeof DeviceOrientationEvent === 'undefined') {
        throw new Error('This device does not report motion sensors, so AR Sky cannot tell where you are pointing.');
      }
      if (motionPermission) {
        const answer = await motionPermission;
        if (answer !== 'granted') {
          throw new Error('Motion blocked — AR Sky needs motion access to know where your phone is pointing. Allow motion sensors, then try again.');
        }
      }
      window.addEventListener('deviceorientationabsolute', handleOrientation, true);
      window.addEventListener('deviceorientation', handleOrientation, true);
      const publish = () => {
        const b = basisRef.current;
        if (b && mountedRef.current) {
          setBasis(prev => (prev && Math.abs(prev.headingDeg - b.headingDeg) < 0.05 && Math.abs(prev.pitchDeg - b.pitchDeg) < 0.05 ? prev : b));
        }
        /* The reckoning clock: ~10 Hz is plenty — at jet speed a label
           moves ~13 m a tick, sub-pixel at sky distances — and it keeps
           the labels gliding even with the phone held dead still, when
           the basis above never changes. */
        const now = Date.now();
        if (mountedRef.current && now - lastTickRef.current >= 100) {
          lastTickRef.current = now;
          setNowMs(now);
        }
        rafRef.current = requestAnimationFrame(publish);
      };
      rafRef.current = requestAnimationFrame(publish);

      if (!mountedRef.current) return;
      setPhase('active');
      void fetchFlights();
      feedTimerRef.current = setInterval(() => { void fetchFlights(); }, FEED_REFRESH_MS);
    } catch (err) {
      teardown();
      setStream(null);
      if (!mountedRef.current) return;
      const geoErr = err as GeolocationPositionError | undefined;
      if (geoErr && typeof geoErr.code === 'number' && geoErr.code === 1) {
        setErrorMsg('Location blocked — AR Sky needs your location to place aircraft around you. Allow location for this site in your browser settings, then try again.');
      } else if (geoErr && typeof geoErr.code === 'number') {
        setErrorMsg('Your location could not be found just now. AR Sky works best outdoors with a clear view of the sky — try again there.');
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'AR Sky could not start on this device.');
      }
      setPhase('error');
    }
  }, [fetchFlights, handleOrientation, teardown]);

  const close = useCallback(() => {
    window.removeEventListener('deviceorientationabsolute', handleOrientation, true);
    window.removeEventListener('deviceorientation', handleOrientation, true);
    teardown();
    onClose();
  }, [handleOrientation, teardown, onClose]);

  /* Remove the orientation listeners on unmount too (teardown handles
     hardware; these live on window). */
  useEffect(() => () => {
    window.removeEventListener('deviceorientationabsolute', handleOrientation, true);
    window.removeEventListener('deviceorientation', handleOrientation, true);
  }, [handleOrientation]);

  const projection = useMemo(() => {
    if (!observer || !basis) return { labels: [] as ProjectedAircraft[], inRange: 0 };
    /* Reckon the batch to now first — labels glide on each aircraft's
       own track and speed between fetches (lib/ar-sky), then snap to
       the true positions when the next payload lands. */
    return projectAircraft(observer, deadReckonFlights(flights, feedAtMs, nowMs), basis, aspect);
  }, [observer, basis, flights, feedAtMs, nowMs, aspect]);

  const selected = useMemo(() => {
    if (!selectedId) return null;
    return projection.labels.find(l => (l.flight.icao24 || flightName(l.flight)) === selectedId) ?? null;
  }, [projection, selectedId]);

  if (typeof document === 'undefined') return null;

  const heading = basis?.headingDeg ?? null;
  const panel = 'border border-white/12 bg-black/85 backdrop-blur-sm';

  return createPortal(
    <div ref={rootRef} className="fixed inset-0 z-[960] overflow-hidden bg-black" role="dialog" aria-label="AR Sky — live aircraft in your sky">
      {/* Camera backdrop */}
      {stream && (
        <video ref={videoRef} className="absolute inset-0 h-full w-full object-cover" playsInline muted autoPlay aria-hidden="true" />
      )}
      {!stream && <div className="absolute inset-0 bg-[#05070a]" aria-hidden="true" />}

      {/* Header: title, compass strip, close */}
      <div className="absolute inset-x-0 top-0 z-20 flex items-start gap-2 p-3">
        <div className={`flex items-center gap-2 px-2.5 py-1.5 ${panel}`}>
          <ScanEye className="h-4 w-4 text-[var(--gold-primary)]" />
          <span className="font-mono text-[11px] font-bold tracking-[0.25em] text-white">AR SKY</span>
        </div>
        {phase === 'active' && heading != null && (
          <div className={`relative mx-auto h-8 w-[min(46vw,300px)] overflow-hidden ${panel}`} aria-hidden="true">
            {CARDINALS.map(c => {
              const rel = wrapDeg(c.deg - heading);
              if (Math.abs(rel) > 45) return null;
              return (
                <span
                  key={c.label}
                  className={`absolute top-1/2 -translate-x-1/2 -translate-y-1/2 font-mono text-[10px] font-bold ${c.label === 'N' ? 'text-[#FF7043]' : 'text-white/70'}`}
                  style={{ left: `${50 + (rel / 45) * 50}%` }}
                >
                  {c.label}
                </span>
              );
            })}
            <span className="absolute left-1/2 top-0 h-2 w-px -translate-x-1/2 bg-[var(--gold-primary)]" />
            <span className="absolute bottom-0.5 left-1/2 -translate-x-1/2 font-mono text-[8px] tabular-nums text-white/60">
              {String(Math.round(heading)).padStart(3, '0')}°
            </span>
          </div>
        )}
        <button onClick={close} className={`ml-auto flex items-center gap-1.5 px-2.5 py-1.5 font-mono text-[9px] uppercase tracking-[0.15em] text-white/70 transition-colors hover:bg-white/10 hover:text-white ${panel}`} title="Back to the map">
          <X className="h-3.5 w-3.5" /> Map
        </button>
      </div>

      {/* Aircraft labels */}
      {phase === 'active' && basis && projection.labels.map(l => {
        const id = l.flight.icao24 || flightName(l.flight);
        const isSel = selectedId === id;
        return (
          <button
            key={id}
            onClick={() => setSelectedId(isSel ? null : id)}
            className={`absolute z-10 -translate-x-1/2 -translate-y-full px-2 py-1 text-center transition-colors ${isSel ? 'border border-[var(--gold-primary)]/70 bg-black/85' : 'border border-white/25 bg-black/60 hover:bg-black/80'} backdrop-blur-[2px]`}
            style={{ left: `${l.x * 100}%`, top: `${l.y * 100}%` }}
            aria-label={`${flightName(l.flight)}, ${l.flight.alt != null ? fmtAltFt(l.flight.alt) : 'altitude unreported'}, ${fmtDist(l.distanceKm)} away`}
          >
            <span className="block font-mono text-[10px] font-bold leading-tight tracking-wider text-white">{flightName(l.flight)}</span>
            <span className="block font-mono text-[8px] leading-tight tabular-nums text-white/65">
              {l.flight.alt != null ? fmtAltFt(l.flight.alt) : 'ALT —'} · {fmtDist(l.distanceKm)}
            </span>
            <span className="mx-auto mt-0.5 block h-1 w-1 rotate-45 bg-[var(--gold-primary)]" aria-hidden="true" />
          </button>
        );
      })}

      {/* Status line */}
      {phase === 'active' && (
        <div className="absolute inset-x-0 bottom-3 z-20 flex justify-center px-3 pointer-events-none">
          <div className={`px-2.5 py-1.5 text-center font-mono text-[9px] uppercase tracking-[0.15em] text-white/70 ${panel}`}>
            {!hasOrientation
              ? 'No compass data yet — move the phone in a slow figure-8 to wake the sensors'
              : feedState === 'down'
                ? 'Live flight feed unreachable — retrying'
                : feedState === 'waiting'
                  ? 'Loading the live flight feed…'
                  : projection.inRange === 0
                    ? `No aircraft within ${AR_RANGE_KM} km right now`
                    : `${projection.inRange} aircraft in your sky · ${projection.labels.length} in frame`}
          </div>
        </div>
      )}

      {/* Selected aircraft — only the fields the feed actually carries */}
      {phase === 'active' && selected && (
        <div className={`absolute inset-x-3 bottom-12 z-20 p-3 sm:inset-x-auto sm:right-3 sm:w-[320px] ${panel}`} role="status">
          <div className="flex items-start gap-2">
            <Plane className="mt-0.5 h-4 w-4 shrink-0 text-[var(--gold-primary)]" />
            <div className="min-w-0 flex-1">
              <div className="font-mono text-[13px] font-bold tracking-wider text-white">{flightName(selected.flight)}</div>
              {(selected.flight.model || (selected.flight.registration && selected.flight.registration !== 'N/A')) && (
                <div className="font-mono text-[9px] uppercase tracking-wider text-white/45">
                  {selected.flight.model && selected.flight.model !== 'Unknown' ? selected.flight.model : ''}
                  {selected.flight.model && selected.flight.registration && selected.flight.registration !== 'N/A' ? ' · ' : ''}
                  {selected.flight.registration && selected.flight.registration !== 'N/A' ? selected.flight.registration : ''}
                </div>
              )}
            </div>
            <button onClick={() => setSelectedId(null)} className="p-1 text-white/50 transition-colors hover:text-white" title="Close aircraft details">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="mt-2 grid grid-cols-3 gap-x-3 gap-y-1.5 font-mono text-[10px] tabular-nums">
            {selected.flight.alt != null && (
              <div><div className="text-[8px] uppercase tracking-wider text-white/35">Altitude</div><div className="text-white/90">{fmtAltFt(selected.flight.alt)}</div></div>
            )}
            {typeof selected.flight.speed_knots === 'number' && (
              <div><div className="text-[8px] uppercase tracking-wider text-white/35">Speed</div><div className="text-white/90">{Math.round(selected.flight.speed_knots)} kt</div></div>
            )}
            {typeof selected.flight.heading === 'number' && (
              <div><div className="text-[8px] uppercase tracking-wider text-white/35">Heading</div><div className="text-white/90">{String(Math.round(selected.flight.heading)).padStart(3, '0')}°</div></div>
            )}
            <div><div className="text-[8px] uppercase tracking-wider text-white/35">Distance</div><div className="text-white/90">{fmtDist(selected.distanceKm)}</div></div>
            <div><div className="text-[8px] uppercase tracking-wider text-white/35">Bearing</div><div className="text-white/90">{String(Math.round(selected.bearingDeg)).padStart(3, '0')}°</div></div>
            <div><div className="text-[8px] uppercase tracking-wider text-white/35">Elevation</div><div className="text-white/90">{selected.elevationDeg.toFixed(1)}°</div></div>
            {selected.flight.squawk && (
              <div><div className="text-[8px] uppercase tracking-wider text-white/35">Squawk</div><div className="text-white/90">{selected.flight.squawk}</div></div>
            )}
          </div>
        </div>
      )}

      {/* Intro — what this is, and the three asks */}
      {(phase === 'intro' || phase === 'starting') && (
        <div className="absolute inset-0 z-30 flex items-center justify-center p-4">
          <div className={`w-[min(92vw,420px)] p-4 ${panel}`}>
            <div className="flex items-center gap-2">
              <ScanEye className="h-5 w-5 text-[var(--gold-primary)]" />
              <span className="font-mono text-[13px] font-bold tracking-[0.25em] text-white">AR SKY</span>
            </div>
            <p className="mt-2 text-[12px] leading-relaxed text-white/75">
              Point your phone at the sky and see the real aircraft up there — live from the same
              flight feed as the map, placed by your position and where the phone is pointing.
            </p>
            <div className="mt-3 space-y-2 font-mono text-[10px] leading-relaxed tracking-wider text-white/60">
              <div className="flex gap-2"><LocateFixed className="h-3.5 w-3.5 shrink-0 text-[var(--gold-primary)]" /><span><span className="text-white/85">LOCATION</span> — so aircraft can be placed around you.</span></div>
              <div className="flex gap-2"><Camera className="h-3.5 w-3.5 shrink-0 text-[var(--gold-primary)]" /><span><span className="text-white/85">CAMERA</span> — the rear camera becomes the sky behind the labels. Nothing is recorded or sent anywhere.</span></div>
              <div className="flex gap-2"><Compass className="h-3.5 w-3.5 shrink-0 text-[var(--gold-primary)]" /><span><span className="text-white/85">MOTION</span> — so the labels follow where you point. On iPhone this one pops up first, the moment you tap Start.</span></div>
            </div>
            <p className="mt-3 font-mono text-[8px] uppercase leading-relaxed tracking-wider text-white/35">
              Works best outdoors. Phone compasses drift a little, so a label can sit a few degrees off its aircraft.
            </p>
            <div className="mt-4 flex gap-2">
              <button
                onClick={() => { void start(); }}
                disabled={phase === 'starting'}
                className="flex-1 border border-[var(--gold-primary)]/60 bg-[var(--gold-primary)]/15 px-3 py-2.5 font-mono text-[10px] font-bold uppercase tracking-[0.2em] text-[var(--gold-primary)] transition-colors hover:bg-[var(--gold-primary)]/25 disabled:opacity-50"
              >
                {phase === 'starting' ? (startStep || 'Starting…') : 'Start AR Sky'}
              </button>
              <button onClick={close} className="border border-white/15 px-3 py-2.5 font-mono text-[10px] uppercase tracking-[0.2em] text-white/60 transition-colors hover:bg-white/10 hover:text-white">
                Not now
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Error — plain words, one way back */}
      {phase === 'error' && (
        <div className="absolute inset-0 z-30 flex items-center justify-center p-4">
          <div className={`w-[min(92vw,420px)] p-4 ${panel}`}>
            <div className="flex items-center gap-2">
              <ScanEye className="h-5 w-5 text-[#FF7043]" />
              <span className="font-mono text-[13px] font-bold tracking-[0.25em] text-white">AR SKY CAN&apos;T START</span>
            </div>
            <p className="mt-2 text-[12px] leading-relaxed text-white/75">{errorMsg}</p>
            <div className="mt-4 flex gap-2">
              <button onClick={() => setPhase('intro')} className="flex-1 border border-[var(--gold-primary)]/60 bg-[var(--gold-primary)]/15 px-3 py-2.5 font-mono text-[10px] font-bold uppercase tracking-[0.2em] text-[var(--gold-primary)] transition-colors hover:bg-[var(--gold-primary)]/25">
                Try again
              </button>
              <button onClick={close} className="flex-1 border border-white/15 px-3 py-2.5 font-mono text-[10px] uppercase tracking-[0.2em] text-white/60 transition-colors hover:bg-white/10 hover:text-white">
                Back to map
              </button>
            </div>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
