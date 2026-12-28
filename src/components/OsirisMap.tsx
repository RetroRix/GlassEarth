'use client';

import { buildGeometry, closeRing, drawReducer, initialDrawState, measure, type DrawAction, type DrawMode, type DrawProgress, type DrawResult, type DrawState } from '@/lib/draw';
import { useEffect, useRef, useState, useCallback, memo } from 'react';
import * as maplibregl from 'maplibre-gl';
import { installTerrainTileProtocol } from '@/lib/terrain-tiles';
import { rehomeLookOverlay } from '@/lib/sensor-looks';
import { CLOUDS_ATTRIBUTION, CLOUDS_CREDIT, CLOUDS_LAYER, frameTime } from '@/lib/live-clouds';
import { createCloudLayer } from '@/lib/live-clouds-layer';
import { WIND_ATTRIBUTION } from '@/lib/wind-layer';
import { attachOi, type OiGlobe, type OiHover } from '@/lib/oi/globe';
import { attachHighlights, type Highlighter } from '@/lib/oi/highlights';
import type { Highlight } from '@/lib/oi/assist/tools';
import { createSatelliteLayer, parseColor, SAT_MAX_ZOOM, type SatPoint } from '@/lib/satellite-layer';
import { MAP_DEFAULTS, MAP_PALETTE_KEYS, readMapPalette, satColorFor, type MapPalette } from '@/lib/map-palette';
import { CAMERA_SETTLE_MS, cameraGhostFadeMs, cameraGhostPaint, cameraGhostState, type CameraGhostState } from '@/lib/camera-ghosting';
import {
  COCKPIT_PITCH, COCKPIT_ZOOM,
  absenceIsLoss, advanceFix, createFollowSmoother, mapPopupsAllowed, nextAbsenceMs, type CockpitFix,
} from '@/lib/cockpit';
import { routeLineFeatures, type CockpitRouteGeometry } from '@/lib/cockpit-osd';
import {
  PFD_BAND_HEIGHT_DESKTOP_PX, PFD_BAND_HEIGHT_MOBILE_PX,
  cockpitRidePadding, rideSkySpec, satelliteTileUrl,
} from '@/lib/cockpit-pfd';
import { RIDE_WEDGE_LAYER_ID, createRideWedgeLayer } from '@/lib/ride-wedge-layer';
import {
  SATELLITE_REFERENCE_ANCHOR, SATELLITE_REFERENCE_LAYERS,
  SATELLITE_REFERENCE_MAX_ZOOM, SATELLITE_REFERENCE_TILE_SIZE,
} from '@/lib/satellite-reference';
import {
  buildRoutePath, sampleRoute, flownCoords, routeFlightDurationMs, routeFlightZoom,
  turnToward, ROUTE_FLIGHT_PITCH, ROUTE_FLIGHT_TURN_DEG_PER_SEC,
} from '@/lib/route-flight';
import { STYLE_EVENT } from '@/lib/style-tokens';
import { arrivalBeacons } from '@/lib/malware-intel';
import { ALERT_KINDS, timeAgo, type AlertKind } from '@/lib/alert-digest';
import SatelliteCard, { type SatelliteDetail } from '@/components/SatelliteCard';
import CctvPreviews, { type PreviewCamera } from '@/components/CctvPreviews';
import MapControls from '@/components/MapControls';
import WindBar from '@/components/WindBar';
import RainBar from '@/components/RainBar';
import WxImageryBar from '@/components/WxImageryBar';
import DateCompareBar from '@/components/DateCompareBar';
import CycloneLayers from '@/components/CycloneLayers';
import FirePerimeterLayers from '@/components/FirePerimeterLayers';
import LaunchLayers from '@/components/LaunchLayers';
import DsnLayers from '@/components/DsnLayers';
import StreetPhotoLayers from '@/components/StreetPhotoLayers';
import { DOCK } from '@/components/TimeBox';
import LiveNewsPreviews, { type PreviewFeed } from '@/components/LiveNewsPreviews';
import { attachTerrain, type TerrainStatus } from '@/lib/map-terrain';

import { applyMapProjection } from '@/lib/map-projection';
import { attachTransit, type TransitStatus } from '@/lib/transit-layer';
import { attachTrafficSim, type TrafficSimStatus } from '@/lib/traffic-sim-layer';

/** The catalogue fields the satellite layer and its popup actually read. */
interface SatelliteRow {
  name: string;
  lat: number;
  lng: number;
  alt: number;
  color?: string;
  mission?: string;
  category?: string;
  noradId?: string;
}
import 'maplibre-gl/dist/maplibre-gl.css';

/**
 * Layers with their own click handlers. The satellite pick and the transit
 * vehicles defer to these, and to nothing else: the basemap, the night shade
 * and other fills are not click targets.
 */
const CLICKABLE_LAYERS: ReadonlySet<string> = new Set(['cctv-dots','eq-circles','fires-heat',
  'gdelt-dots','weather-dots','infra-dots','maritime-dots','choke-dots','news-dots',
  'balloon-dots','rad-dots','ship-dots','scan-targets-dots',
  'sdk-sea','sdk-air','sdk-intel','malware-dots','cyber-heads','gdelt-events-dots',
  'cf-outage-dots','cf-attack-dots','flight-dots','military-dots','jet-dots','private-dots','alert-pin-dots',
  'transit-coverage-dots']);

/* Camera-name labels under the DAY theme. The label otherwise takes the
   camera palette colour, which in day is a mid green picked for the dots:
   at 9px over Positron's pale ground the names washed out. Day gets its
   own treatment — deep green, white halo, full opacity, a step larger.
   Core and ghost keep the original label paint exactly; only the day
   branches below consult this. */
const CCTV_LABEL_DAY = {
  color: '#0A4D2E',
  halo: '#FFFFFF',
  haloWidth: 2,
  opacity: 1,
  size: 11,
} as const;

interface OsirisMapProps {
  data: any;
  activeLayers: Record<string, boolean>;
  onEntityClick?: (entity: any) => void;
  onMouseCoords?: (coords: { lat: number; lng: number }) => void;
  onRightClick?: (coords: { lat: number; lng: number }) => void;
  onViewStateChange?: (vs: { zoom: number; latitude: number; longitude: number; bearing: number; pitch: number }) => void;
  /** `alertId` also opens that Live Alert's pin once the camera arrives.
   *  `duration` overrides the default 2 s flight. */
  flyToLocation?: { lat: number; lng: number; zoom?: number; bearing?: number; pitch?: number; alertId?: string; duration?: number; ts: number } | null;
  /** Fires once, when the map has drawn its first complete frame. */
  onReady?: () => void;
  /** Which Live Alerts to pin — the reports the feed is showing. Null pins them all. */
  alertPinIds?: string[] | null;
  /** The camera open in the viewer, if any. Its dot is exempt from camera
   *  ghosting (lib/camera-ghosting): it rides its own layer at full strength
   *  whatever the rest of the dots are doing. */
  openCameraId?: string | null;
  projection?: 'mercator' | 'globe';
  terrainEnabled?: boolean;
  terrainRetry?: number;
  terrainFocus?: number;
  onTerrainStatusChange?: (status: TerrainStatus) => void;
  /** Turns a layer off, from the power button on its box (Wind, Rain). */
  onLayerOff?: (key: string) => void;
  /** The Date Compare divider was genuinely swiped (see DateCompareBar). */
  onDateCompareSwiped?: () => void;

  mapStyle?: string;
  scanTargets?: any[];
  demoMode?: boolean;
  theme?: 'core' | 'ghost' | 'day';
  drawnPolygons?: Array<{ id: string; name: string; geojson: GeoJSON.Feature<GeoJSON.Polygon | GeoJSON.LineString>; color: string }>;
  arcgisLayers?: Array<{ id: string; title: string; geojson: any; color?: string; opacity?: number }>;
  /** Active draw mode, or null when not drawing. */
  drawMode?: DrawMode | null;
  onDrawProgress?: (p: DrawProgress | null) => void;
  onDrawCancel?: () => void;
  /**
   * Undo / finish / cancel driven from a button rather than the keyboard.
   * Carries a seq so pressing the same button twice still registers.
   */
  drawCommand?: { action: DrawAction["type"]; seq: number } | null;
  onDrawComplete?: (result: DrawResult) => void;
  onMapCenter?: (coords: { lat: number; lng: number; bounds?: { west: number; south: number; east: number; north: number } }) => void;
  /** What the Live Transit layer can see, for the layer panel; null while it is off. */
  onTransitStatus?: (status: TransitStatus | null) => void;
  /** What the SIMULATED traffic layer is doing, for the layer panel; null while it is off. */
  onTrafficSimStatus?: (status: TrafficSimStatus | null) => void;
  /** Active turn-by-turn route drawn as a line with origin/destination pins. */
  route?: {
    geometry: { type: 'LineString'; coordinates: [number, number][] };
    from: { lat: number; lng: number };
    to: { lat: number; lng: number };
    /** Unselected alternatives, drawn dimmed behind the active line. */
    alternates?: Array<{ type: 'LineString'; coordinates: [number, number][] }>;
    /** Highlighted portion for the step the operator has selected. */
    activeSegment?: [number, number][] | null;
  } | null;
  /** Live position from the browser — drawn as a pulsing dot with accuracy ring. */
  userLocation?: { lat: number; lng: number; accuracy?: number; heading?: number | null } | null;
  /** Keep the camera centred on userLocation as it moves. */
  followUser?: boolean;
  /** Fired when the operator pans/zooms/rotates while follow mode is on. */
  onFollowInterrupt?: () => void;
  /** Live navigation: tighter zoom and the map turned to face travel direction. */
  navigating?: boolean;
  /** Corroborated endpoint airports for watched aircraft, keyed by icao24. */
  aircraftAirports?: Record<string, Array<{ icao: string; iata?: string; city?: string; lat: number; lng: number }>>;
  /** Hands the page OI's globe layer, so a run draws without re-rendering the map. Null when it goes. */
  onOiGlobe?: (globe: OiGlobe | null) => void;
  /** A shared-link target the page has just re-found in the live feed:
   *  open its popup exactly as if it had been clicked. `ts` stamps each
   *  resolution so re-finding the same target later still registers. */
  shareFocus?: { kind: 'flight' | 'ship'; id: string; ts: number } | null;
  /** Look Up panel focus: select this satellite exactly the way a click
   *  on its marker does — readout card plus orbit track. */
  focusSatellite?: { noradId: string; ts: number } | null;
  /** Ride along with this aircraft in the cockpit view (lib/cockpit). While
   *  set, the map's camera follows the aircraft; `locked` false means the
   *  visitor grabbed the map and the follow — not the ride — is paused. */
  cockpitTarget?: { icao24: string; locked: boolean } | null;
  /** The ridden aircraft's route (lib/cockpit-osd): the flown track plus the
   *  corroborated destination, drawn as a line under the ride. */
  cockpitRoute?: CockpitRouteGeometry | null;
  /** The visitor grabbed the map mid-ride (a real gesture, never our own camera moves). */
  onCockpitGrab?: () => void;
  /** The ridden aircraft landed or left the feed — the ride should end. */
  onCockpitLost?: (reason: 'landed' | 'lost') => void;
  /** The satellite imagery a ride defaults to is unreachable (its tiles
   *  failed the probe) — the page falls the ride back to the visitor's
   *  previous style rather than leaving a blank or broken basemap. */
  onCockpitSatelliteFailed?: () => void;
  /** Fly-the-route (lib/route-flight): while set, the map's camera tours the
   *  given route geometry — pitched, bearing following the road. `playing`
   *  false parks the camera mid-route; `seq` restarts the flight when it
   *  changes. The page owns start/pause/exit; the map owns the clock. */
  routeFlight?: { coordinates: [number, number][]; playing: boolean; seq: number } | null;
  /** Flight progress, 0..1 — throttled, for the page's progress bar. */
  onRouteFlightProgress?: (fraction: number) => void;
  /** The flight reached the destination. */
  onRouteFlightEnd?: () => void;
  /** The visitor grabbed the map mid-flight (a real gesture) — pause the tour. */
  onRouteFlightGrab?: () => void;
  /** Directions is armed to take its next endpoint from a map click. */
  routePickMode?: boolean;
  /** A map click while routePickMode is armed. */
  onRoutePick?: (pt: { lat: number; lng: number }) => void;
  /** The Place Dossier is armed to take its spot from a map click. */
  placePickMode?: boolean;
  /** A map click while placePickMode is armed. */
  onPlacePick?: (pt: { lat: number; lng: number }) => void;
  /** A piece of OI's analysis was clicked: an arc ("link:<id>") or a point ("a:<actor>", "e:<event>"…); null for empty map. */
  onOiSelect?: (key: string | null) => void;
  /** The pointer is over a piece of OI's analysis, or has left it. */
  onOiHover?: (hover: OiHover | null) => void;
  /** OI's camera started or stopped following the run. */
  onOiFollow?: (following: boolean) => void;
  /** What OI Assist has marked on the map: found things, named places, a searched area. */
  oiHighlight?: Highlight | null;
  /** The cameras open on the camera wall, in their order there: each is ringed and numbered as its tile is. */
  pickedCameras?: { id: string; lat: number; lng: number }[];
}

function computeSolarTerminator(): [number, number][] {
  const now = new Date();
  const dayOfYear = Math.floor((now.getTime() - new Date(now.getFullYear(), 0, 0).getTime()) / 86400000);
  const declination = -23.44 * Math.cos((2 * Math.PI / 365) * (dayOfYear + 10));
  const decRad = declination * Math.PI / 180;
  const utcHours = now.getUTCHours() + now.getUTCMinutes() / 60;
  const subsolarLng = (12 - utcHours) * 15;
  const points: [number, number][] = [];
  for (let lng = -180; lng <= 180; lng += 2) {
    const lngRad = (lng - subsolarLng) * Math.PI / 180;
    const lat = Math.atan(-Math.cos(lngRad) / Math.tan(decRad)) * 180 / Math.PI;
    points.push([lng, lat]);
  }
  const darkSide = declination >= 0 ? -90 : 90;
  points.push([180, darkSide]);
  points.push([-180, darkSide]);
  points.push(points[0]);
  return points;
}

const EMPTY_FC = { type: 'FeatureCollection' as const, features: [] };
const NO_CAMERAS: { id: string; lat: number; lng: number }[] = [];

/** A colour, or an expression for one, as addLayer takes it. */
type LayerColor = NonNullable<Extract<Parameters<maplibregl.Map['addLayer']>[0], { type: 'circle' }>['paint']>['circle-color'];

/** A Live Alerts report as /api/news sends it — only the fields a pin reads. */
interface PinnedReport {
  id: string;
  alert_kind?: string;
  title: string;
  source_name: string;
  lean?: string | null;
  published: string;
  link?: string | null;
  coords?: [number, number] | null;
  place?: { name: string; label: string; precision: string } | null;
  media?: { kind?: string; video?: string | null; thumb?: string | null; duration?: string | null } | null;
}

/** A report posted this recently gets the pulsing ring. */
const ALERT_FRESH_MS = 15 * 60_000;

/** Two right-clicks count as one double right-click this close in time… */
const DOUBLE_RIGHT_MS = 500;
/** …and this close on screen, so a second click elsewhere starts afresh. */
const DOUBLE_RIGHT_SLOP_PX = 12;

/** What a pin carries: flat, as map feature properties must be. */
interface AlertPinProps {
  id: string;
  kind: AlertKind;
  /** Reports pinned to this same place, this one included. */
  stack: number;
  /** Posted in the last quarter of an hour. */
  fresh: boolean;
  title: string;
  source_name: string;
  lean: string;
  published: string;
  link: string;
  place_name: string;
  place_label: string;
  precision: string;
  media_kind: string;
  video: string;
  thumb: string;
  duration: string;
}

interface AlertPinFeature {
  type: 'Feature';
  geometry: { type: 'Point'; coordinates: [number, number] };
  properties: AlertPinProps;
}

function OsirisMap({ data, activeLayers, onEntityClick, onMouseCoords, onRightClick, onViewStateChange, onReady, flyToLocation, alertPinIds = null, openCameraId = null, projection = 'globe', terrainEnabled = false, terrainRetry = 0, terrainFocus = 0, onTerrainStatusChange, onLayerOff, onDateCompareSwiped, mapStyle = 'dark', scanTargets = [], demoMode = false, theme = 'core', drawnPolygons = [], arcgisLayers = [], drawMode = null, onDrawComplete, onDrawProgress, onDrawCancel, drawCommand = null, onMapCenter, onTransitStatus, onTrafficSimStatus, route = null, userLocation = null, followUser = false, onFollowInterrupt, navigating = false, aircraftAirports = {}, onOiGlobe, onOiSelect, onOiHover, onOiFollow, oiHighlight = null, pickedCameras = NO_CAMERAS, cockpitTarget = null, cockpitRoute = null, onCockpitGrab, onCockpitLost, onCockpitSatelliteFailed, routeFlight = null, onRouteFlightProgress, onRouteFlightEnd, onRouteFlightGrab, routePickMode = false, onRoutePick, placePickMode = false, onPlacePick, shareFocus = null, focusSatellite = null }: OsirisMapProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const popupRef = useRef<maplibregl.Popup | null>(null);
  /* The flight/ship popup builders, registered by the map-init effect so a
     shared-link target the page resolved can open the very popup a click
     would have opened (lib/share-target). Null until the map exists. */
  const focusPopupRef = useRef<{
    flight: (p: Record<string, unknown>, coords: [number, number]) => void;
    ship: (p: Record<string, unknown>, coords: [number, number]) => void;
  } | null>(null);
  /* Whether the camera dots are populated or ghosted right now — see
     lib/camera-ghosting. A ref because the map handlers that drive it are
     registered once on load, and the recolour effect consults it too. The
     map opens on the globe, which is ghost country. */
  const cameraGhostRef = useRef<CameraGhostState>('ghost');
  /* Latest data prop, for the cockpit follow loop — it samples the feed
   *  from a rAF loop, long after the render that delivered the data. */
  const dataRef = useRef(data);
  /* True while a cockpit ride owns the camera. The settled-view reporter
   *  consults it: a ride crosses the whole map, and none of those passing
   *  views belongs in the page's view history or last-view memory. */
  const cockpitActiveRef = useRef(false);
  const cockpitGrabRef = useRef(onCockpitGrab);
  const cockpitLostRef = useRef(onCockpitLost);
  const cockpitRouteRef = useRef(cockpitRoute);
  const cockpitTargetRef = useRef(cockpitTarget);
  const cockpitSatFailedRef = useRef(onCockpitSatelliteFailed);
  const probedSatelliteRideRef = useRef<string | null>(null);
  /* Fly-the-route: the flight spec + callbacks ride in refs so the rAF loop
   * (registered once per flight) always reads the latest playing flag
   * without tearing the clock down on every pause/resume render. */
  const routeFlightRef = useRef(routeFlight);
  const routeFlightCbRef = useRef({ onRouteFlightProgress, onRouteFlightEnd, onRouteFlightGrab });
  const routePickRef = useRef(routePickMode);
  const routePickCbRef = useRef(onRoutePick);
  const placePickRef = useRef(placePickMode);
  const placePickCbRef = useRef(onPlacePick);
  /* The Live Alert pins currently drawn, and the opener for one of them, so
     the feed's locate button can land on a pin and open it. */
  const alertPinsRef = useRef<AlertPinFeature[]>([]);
  const openAlertPinRef = useRef<((id: string) => void) | null>(null);
  const [mapReady, setMapReady] = useState(false);

  // Do not replay an earlier explicit zoom request after theme/retry remounts.
  const lastTerrainFocus = useRef(terrainFocus);
  const wasNavigating = useRef(false);
  /**
   * What the map's own layers draw with, mirrored out of the `--map-*` custom
   * properties. Held in state rather than read at each use so a change re-runs
   * the recolour effects; held in a ref as well for the click handlers, which
   * are registered once on load and would otherwise close over the first value.
   */
  const [palette, setPalette] = useState<MapPalette>(MAP_DEFAULTS);
  const paletteRef = useRef(palette);
  useEffect(() => { paletteRef.current = palette; }, [palette]);
  const onReadyRef = useRef(onReady);
  useEffect(() => { onReadyRef.current = onReady; }, [onReady]);
  const prevDrawnPolygonsRef = useRef<string[]>([]);
  const prevArcgisLayersRef = useRef<string[]>([]);
  const satLayerRef = useRef<ReturnType<typeof createSatelliteLayer> | null>(null);
  const cloudLayerRef = useRef<ReturnType<typeof createCloudLayer> | null>(null);
  const onOiGlobeRef = useRef(onOiGlobe);
  const onOiSelectRef = useRef(onOiSelect);
  const onOiHoverRef = useRef(onOiHover);
  const onOiFollowRef = useRef(onOiFollow);
  const oiGlobeRef = useRef<OiGlobe | null>(null);
  useEffect(() => {
    onOiGlobeRef.current = onOiGlobe;
    onOiSelectRef.current = onOiSelect;
    onOiHoverRef.current = onOiHover;
    onOiFollowRef.current = onOiFollow;
  }, [onOiGlobe, onOiSelect, onOiHover, onOiFollow]);
  // pick() returns an index into the array last handed to setPoints, so the
  // matching catalogue rows are kept in the same order to resolve it.
  const satRowsRef = useRef<SatelliteRow[]>([]);
  /** Index of the selected satellite in the array last handed to setPoints. */
  const satPickedRef = useRef<number | null>(null);
  /** The selection's NORAD id. The index moves whenever the catalogue is
   *  re-polled and re-filtered; the id does not, so it is what identifies the
   *  selection across a refresh and what discards a late orbit reply. */
  const satSelectedIdRef = useRef<string | null>(null);
  /** When the catalogue positions were propagated for, so an orbit can be drawn
   *  around the marker rather than around the moment it was clicked. */
  const satEpochRef = useRef<number | null>(null);
  const [selectedSat, setSelectedSat] = useState<SatelliteDetail | null>(null);

  /** Drops the selection: the ring, the orbit track and the readout together.
   *  Leaving any one of them behind is what made a closed popup look like a
   *  still-selected satellite. */
  const clearSat = useCallback(() => {
    if (satPickedRef.current === null && satSelectedIdRef.current === null) return;
    satPickedRef.current = null;
    satSelectedIdRef.current = null;
    satLayerRef.current?.setSelected(null);
    satLayerRef.current?.setOrbit(null);
    setSelectedSat(null);
  }, []);

  /**
   * Select the satellite at `idx` in satRowsRef — the whole selection: the
   * readout card, the highlight ring, and the orbit track fetched for it.
   * This is what a click on a marker does; the Look Up panel's focus
   * request runs the very same code, so a panel tap and a map click can
   * never drift into two behaviours.
   */
  const selectSatelliteAt = useCallback((idx: number) => {
    const layer = satLayerRef.current;
    const p = satRowsRef.current[idx];
    if (!layer || !p) return;

    // The readout is a panel, not a MapLibre popup: a popup can only anchor
    // to a ground coordinate, and these markers are drawn at altitude. Any
    // other layer's popup is still welcome to the screen, but not on top of
    // this selection.
    popupRef.current?.remove();
    layer.setOrbit(null);
    satPickedRef.current = idx;
    satSelectedIdRef.current = p.noradId ?? null;
    layer.setSelected(idx);
    setSelectedSat({ ...p, periodMinutes: null, track: p.noradId ? 'loading' : 'unavailable' });

    // Draw the selected satellite's orbit. Fetched per selection rather
    // than bundled with the catalogue: that payload is already megabytes,
    // and an operator looks at one orbit at a time.
    if (p.noradId) {
      const wanted = p.noradId;
      // A slower reply for a satellite the operator has already moved on
      // from must not draw over the one they are looking at now.
      const stale = () => satSelectedIdRef.current !== wanted;
      const mark = (track: SatelliteDetail['track'], periodMinutes: number | null = null) =>
        setSelectedSat(prev => (prev && prev.noradId === wanted ? { ...prev, track, periodMinutes } : prev));
      const at = satEpochRef.current;
      fetch(`/api/satellites/orbit?id=${encodeURIComponent(wanted)}${at ? `&t=${at}` : ''}`)
        .then(r => (r.ok ? r.json() : null))
        .then(d => {
          if (stale()) return;
          if (!d?.segments?.length) { mark('unavailable'); return; }
          layer.setOrbit(
            d.segments.map((seg: number[][]) => seg.map(([lng, lat, altKm]) => ({ lng, lat, altKm }))),
            parseColor(satColorFor(p.category, p.color, paletteRef.current)),
          );
          mark('ready', typeof d.periodMinutes === 'number' ? d.periodMinutes : null);
        })
        // No track is fine; the satellite still shows — but the readout says so
        // rather than sitting on 'plotting' forever.
        .catch(() => { if (!stale()) mark('unavailable'); });
    }
  }, []);
  const drawingCoordsRef = useRef<number[][]>([]);

  // Create aircraft icon on canvas (for WebGL symbol layer)
  const createIcon = useCallback((map: maplibregl.Map, id: string, color: string, size: number) => {
    if (map.hasImage(id)) return;
    const canvas = document.createElement('canvas');
    canvas.width = size; canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    const cx = size / 2, cy = size / 2;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(cx, cy - size * 0.4);
    ctx.lineTo(cx - size * 0.12, cy + size * 0.1);
    ctx.lineTo(cx - size * 0.4, cy + size * 0.2);
    ctx.lineTo(cx - size * 0.4, cy + size * 0.3);
    ctx.lineTo(cx - size * 0.12, cy + size * 0.15);
    ctx.lineTo(cx, cy + size * 0.35);
    ctx.lineTo(cx + size * 0.12, cy + size * 0.15);
    ctx.lineTo(cx + size * 0.4, cy + size * 0.3);
    ctx.lineTo(cx + size * 0.4, cy + size * 0.2);
    ctx.lineTo(cx + size * 0.12, cy + size * 0.1);
    ctx.closePath();
    ctx.fill();
    map.addImage(id, { width: size, height: size, data: new Uint8Array(ctx.getImageData(0, 0, size, size).data) });
  }, []);

  const createDot = useCallback((map: maplibregl.Map, id: string, color: string, size: number) => {
    if (map.hasImage(id)) return;
    const canvas = document.createElement('canvas');
    canvas.width = size; canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(size/2, size/2, size/2 - 1, 0, Math.PI * 2);
    ctx.fill();
    map.addImage(id, { width: size, height: size, data: new Uint8Array(ctx.getImageData(0, 0, size, size).data) });
  }, []);

  useEffect(() => {
    if (!mapRef.current) return;
    const map = mapRef.current;

    // ── DEMO MODE SPINNING ──
    let spinReq: number | undefined = undefined;
    let isSpinning = false;
    
    const startSpinning = () => {
      if (!map) return;
      isSpinning = true;
      let lastTime = performance.now();
      
      const frame = (time: number) => {
        if (!isSpinning) return;
        
        // Only spin if the user is not actively dragging or zooming the map
        if (!map.isMoving() && !map.isZooming()) {
          const dt = time - lastTime;
          const center = map.getCenter();
          // Adjust spin speed: 0.5 degrees per second
          center.lng += (0.5 * dt) / 1000;
          map.setCenter(center);
        }
        
        lastTime = time;
        spinReq = requestAnimationFrame(frame);
      };
      
      spinReq = requestAnimationFrame(frame);
    };

    if (demoMode) {
      startSpinning();
    } else {
      isSpinning = false;
      if (spinReq) cancelAnimationFrame(spinReq);
    }

    return () => {
      isSpinning = false;
      if (spinReq) cancelAnimationFrame(spinReq);
      if (typeof window !== 'undefined' && (window as any)._globeSpinTimer) {
        clearInterval((window as any)._globeSpinTimer);
      }
    };
  }, [mapReady, demoMode]);

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    
    // Select basemap style. The DAY theme pairs with CARTO Positron —
    // the light sibling of the dark-matter style, same CDN and proxy —
    // so a first-run visitor lands on a light map under the light
    // chrome. The map is keyed by theme in page.tsx, so a theme swap
    // remounts it and this choice is re-made with the new theme.
    const styleUrl = theme === 'day'
      ? 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json'
      : 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json';

    const container = containerRef.current;
    maplibregl.setWorkerUrl(`/vendor/maplibre/${maplibregl.getVersion()}/maplibre-gl-worker.mjs`);
    /* Open on the whole globe, turned to the viewer's side of it. The UTC
       offset is a free, instant stand-in for longitude (15° an hour), so the
       fly-in to their city after the splash is a dive, not a spin round the
       planet. This used to open on Bulgaria at zoom 6.5 for everyone. */
    const facingLng = Math.max(-180, Math.min(180, -new Date().getTimezoneOffset() / 4));
    const baseOptions = {
      container,
      style: styleUrl,
      center: [facingLng, 20] as [number, number], zoom: 1.8, minZoom: 1.5, maxZoom: 18,
      /* The basemap is CARTO's, drawn from OpenStreetMap, and the places on it
         are searched and named through OpenStreetMap too. Both have to be
         credited on the map itself; this was switched off, which is half of
         what Nominatim's operators asked us to put right (issue #16). It is
         collapsed by default so it costs a corner icon, not the view. */
      attributionControl: {
        compact: true,
        // The style credits CARTO and OSM for the map; this credits OSM for the
        // search results, place names and pins that come from Nominatim.
        customAttribution: 'Geocoding © OpenStreetMap contributors',
      } as const,
      maxPitch: 85,
      transformRequest: (url: string) => {
        // Route all CARTO CDN requests through the internal Next.js proxy API
        if (url.includes('cartocdn.com')) {
          const baseUrl = typeof window !== 'undefined' ? window.location.origin : '';
          return { url: `${baseUrl}/api/proxy-tiles?url=${encodeURIComponent(url)}` };
        }
        return { url };
      },
    };

    // MapLibre asks for a high-performance WebGL2 context and throws outright if it
    // cannot get one. Some machines refuse that exact request while still granting a
    // plainer one, so walk down to weaker requests before giving up. The WebGL1 rung
    // this used to have cannot come back: MapLibre 6's ContextType is 'webgl2' alone,
    // so machines that only ever managed WebGL1 are now out of reach either way.
    // Dropping antialias is the last rung left for a struggling GPU.
    const attributeFallbacks: maplibregl.MapOptions['canvasContextAttributes'][] = [
      undefined,
      { powerPreference: 'low-power', failIfMajorPerformanceCaveat: false },
      { powerPreference: 'low-power', failIfMajorPerformanceCaveat: false, antialias: false },
    ];

    let map: maplibregl.Map | undefined;
    for (const canvasContextAttributes of attributeFallbacks) {
      try {
        map = new maplibregl.Map(
          canvasContextAttributes ? { ...baseOptions, canvasContextAttributes } : baseOptions
        );
        break;
      } catch (e) {
        // A failed constructor leaves its canvas behind; the next attempt needs a clean container.
        container.innerHTML = '';
        if (canvasContextAttributes === attributeFallbacks[attributeFallbacks.length - 1]) throw e;
        console.warn('[OSIRIS] WebGL context rejected, retrying with weaker attributes:', e instanceof Error ? e.message : e);
      }
    }
    if (!map) return;

    /* The container is a .maplibregl-map from this moment: if a sensor
       look with a vignette overlay was applied before the map existed,
       home the overlay into the map element now (it must live inside the
       map's box, never over the app's chrome). */
    rehomeLookOverlay();
    map.on('load', () => {
      mapRef.current = map;

      /* Measure the container once the layout has settled. The constructor
         may have read it before it had a size, and a map that starts at the
         400x300 fallback never recovers on its own. */
      map.resize();

      // Theme colors
      const isGhost = theme === 'ghost';
      const phantomPurple = '#B388FF';
      const phantomDark = '#1A0040';
      /* The first paint reads the same `--map-*` properties the recolour
         effects below push in later. Deriving them from `theme` here as well
         is what let the two drift: the effect's ghost palette was four
         distinct violets, this block's was one, and whichever ran last won. */
      const bootStyle = getComputedStyle(document.body);
      const boot = readMapPalette(name => bootStyle.getPropertyValue(name));
      const cameraColor = boot.cctv;
      const flightCom = boot.flightCivil;
      const flightPriv = boot.flightPrivate;
      const flightGov = boot.flightGov;
      const flightMil = boot.flightMilitary;

      // Create icons — OSIRIS Unified Palette
      createIcon(map, 'plane-cyan', flightCom, 24);   
      createIcon(map, 'plane-green', flightPriv, 24);   
      createIcon(map, 'plane-pink', flightGov, 24);    
      createIcon(map, 'plane-red', flightMil, 24);     
      createIcon(map, 'plane-grey', boot.flightUnknown, 24);
      createDot(map, 'dot-gold', isGhost ? phantomPurple : '#D4AF37', 8);
      createDot(map, 'dot-red', isGhost ? phantomPurple : '#D32F2F', 10);
      createDot(map, 'dot-orange', isGhost ? phantomPurple : '#E65100', 10);
      createDot(map, 'dot-green', isGhost ? phantomPurple : '#26A69A', 10);
      createDot(map, 'dot-fire', isGhost ? phantomPurple : '#E65100', 10);
      createDot(map, 'dot-cctv', cameraColor, 10);

      const sources = ['flights','military','jets','private-fl','satellites','earthquakes','gdelt','day-night','cctv','fires','weather','infrastructure','maritime','maritime-choke','maritime-ships','live-news', 'war-alerts-targets', 'war-alerts-lines', 'balloons', 'radiation', 'scan-targets', 'sdk-entities', 'sdk-links', 'malware-nodes', 'malware-new', 'network-mesh', 'cyber-heads', 'gdelt-events', 'cf-outages', 'cf-attacks', 'alert-pins', 'cctv-picked'];
      sources.forEach(s => map.addSource(s, { type: 'geojson', data: EMPTY_FC }));
      // ── US STATE BORDERS ──
      // Bundled Census cartographic-boundary outlines (public/us-states.json,
      // converted from the Census-derived us-atlas states TopoJSON — public
      // domain source data, served from our own origin, no third-party CDN).
      // Added before every other custom layer so the outlines sit directly on
      // the basemap, under all data. Colours are picked per theme at init
      // (the map remounts on a theme swap): a slate line on Positron, a pale
      // steel line on dark matter, each with an opposite-tone casing so the
      // border reads on both. State names come from the basemaps themselves
      // at mid zooms, so no label layer is added here.
      map.addSource('us-states', { type: 'geojson', data: EMPTY_FC });
      map.addLayer({ id: 'us-states-casing', type: 'line', source: 'us-states', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: {
        'line-color': theme === 'day' ? '#ffffff' : '#05070c',
        'line-width': ['interpolate', ['linear'], ['zoom'], 3, 2.2, 8, 4],
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 2, 0.25, 5, 0.45],
      }});
      map.addLayer({ id: 'us-states-line', type: 'line', source: 'us-states', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: {
        'line-color': theme === 'day' ? '#5b6b82' : '#93a7c4',
        'line-width': ['interpolate', ['linear'], ['zoom'], 3, 1.1, 8, 2],
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 2, 0.45, 5, 0.7],
      }});
      fetch('/us-states.json')
        .then(r => (r.ok ? r.json() : null))
        .then(gj => { const src = map.getSource('us-states') as any; if (gj && src) src.setData(gj); })
        .catch(() => { /* borders quietly absent rather than a broken map */ });

      // ── FLIGHT ROUTE VISUALIZATION SOURCES & LAYERS ──

      // Day/Night
      map.addLayer({ id: 'day-night-fill', type: 'fill', source: 'day-night', paint: { 'fill-color': isGhost ? '#0D0030' : '#000022', 'fill-opacity': 0.35 }});

      // Earthquakes — amber threat spectrum
      map.addLayer({ id: 'eq-circles', type: 'circle', source: 'earthquakes', paint: {
        'circle-radius': ['interpolate',['linear'],['get','magnitude'], 2.5,4, 5,12, 7,24],
        'circle-color': ['interpolate',['linear'],['get','magnitude'], 2.5,'#F9A825', 4,'#E65100', 6,'#D32F2F'],
        'circle-opacity': 0.55, 'circle-blur': 0.3, 'circle-stroke-width': 1, 'circle-stroke-color': '#F9A825', 'circle-stroke-opacity': 0.25,
      }});
      map.addLayer({ id: 'eq-label', type: 'symbol', source: 'earthquakes', filter: ['>=',['get','magnitude'],4.5], layout: {
        'text-field': ['concat','M',['to-string',['get','magnitude']]], 'text-size': 9, 'text-font': ['Open Sans Regular'], 'text-offset': [0,1.5],
      }, paint: { 'text-color': '#F9A825', 'text-halo-color': '#000', 'text-halo-width': 1 }});

      // Fires — burnt sienna
      map.addLayer({ id: 'fires-heat', type: 'circle', source: 'fires', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,2, 5,4, 10,8],
        'circle-color': '#E65100', 'circle-opacity': 0.45, 'circle-blur': 0.5,
      }});

      // CCTV — outer glow ring (black/white depending on theme)
      map.addLayer({ id: 'cctv-glow', type: 'circle', source: 'cctv', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,5, 5,8, 10,14, 14,20],
        'circle-color': '#000000', 'circle-opacity': 0.35, 'circle-blur': 1,
      }});
      // CCTV — main dot
      map.addLayer({ id: 'cctv-dots', type: 'circle', source: 'cctv', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,3, 5,5, 10,8, 14,12],
        'circle-color': cameraColor, 'circle-opacity': 0.9,
        'circle-stroke-width': 2.5, 'circle-stroke-color': '#000000', 'circle-stroke-opacity': 0.9,
      }});
      // CCTV — the open camera's dot. Ghosting (lib/camera-ghosting) fades the
      // shared dot layers while exploring; the camera being watched must never
      // fade, so it rides its own layer at full strength, filtered to its id
      // and drawn a step larger so it reads as the pinned one.
      map.addLayer({ id: 'cctv-open', type: 'circle', source: 'cctv', filter: ['==', ['to-string', ['get', 'id']], ''], paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,5, 5,7, 10,10, 14,14],
        'circle-color': cameraColor, 'circle-opacity': 0.9,
        'circle-stroke-width': 2.5, 'circle-stroke-color': '#000000', 'circle-stroke-opacity': 0.9,
      }});
      // CCTV — labels at zoom 10+
      map.addLayer({ id: 'cctv-label', type: 'symbol', source: 'cctv', minzoom: 10, layout: {
        'text-field': ['get','name'], 'text-size': theme === 'day' ? CCTV_LABEL_DAY.size : 9, 'text-font': ['Open Sans Regular'],
        'text-offset': [0, 1.8], 'text-max-width': 12, 'text-allow-overlap': false,
      }, paint: theme === 'day'
        ? { 'text-color': CCTV_LABEL_DAY.color, 'text-halo-color': CCTV_LABEL_DAY.halo, 'text-halo-width': CCTV_LABEL_DAY.haloWidth, 'text-opacity': CCTV_LABEL_DAY.opacity }
        : { 'text-color': cameraColor, 'text-halo-color': '#000000', 'text-halo-width': 1.5, 'text-opacity': 0.8 }});
      // CCTV — the cameras open on the camera wall: a ring, and the number of their tile
      const picked = bootStyle.getPropertyValue('--gold-primary').trim() || '#D4AF37';
      map.addLayer({ id: 'cctv-picked-ring', type: 'circle', source: 'cctv-picked', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,7, 5,9, 10,13, 14,17],
        'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-width': 2, 'circle-stroke-color': picked,
      }});
      map.addLayer({ id: 'cctv-picked-slot', type: 'symbol', source: 'cctv-picked', layout: {
        'text-field': ['to-string', ['get','slot']], 'text-size': 11, 'text-font': ['Open Sans Regular'],
        'text-offset': [0, -1.6], 'text-allow-overlap': true, 'text-ignore-placement': true,
      }, paint: { 'text-color': picked, 'text-halo-color': '#000000', 'text-halo-width': 2 }});

      // GDELT



      // ══ NETWORK INTEL — Live Malware (abuse.ch) — crimson threat ══
      map.addLayer({ id: 'malware-glow', type: 'circle', source: 'malware-nodes', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,6, 5,12, 10,20],
        'circle-color': '#D32F2F', 'circle-opacity': 0.06, 'circle-blur': 0.5,
      }});
      /* Sized by how many live malicious URLs the host serves. A box running
         forty payloads and one running a single sample were the same dot
         before, and they are not the same thing. */
      map.addLayer({ id: 'malware-dots', type: 'circle', source: 'malware-nodes', paint: {
        /* A zoom expression has to be the top-level input to the interpolate,
           so the activity scaling lives in the output stops rather than
           multiplying two curves together. sqrt keeps a host serving 80 URLs
           from dwarfing the map — it reads about three times the single-URL
           dot, not eighty. */
        'circle-radius': ['interpolate',['linear'],['zoom'],
          1,  ['interpolate',['linear'],['sqrt',['max',['get','url_count'],1]], 1,1.6, 3,2.4, 9,4],
          5,  ['interpolate',['linear'],['sqrt',['max',['get','url_count'],1]], 1,3.2, 3,4.8, 9,8],
          10, ['interpolate',['linear'],['sqrt',['max',['get','url_count'],1]], 1,4.8, 3,7.2, 9,12],
        ],
        'circle-color': '#D32F2F',
        'circle-opacity': 0.9,
        'circle-stroke-width': 1, 'circle-stroke-color': '#000000', 'circle-stroke-opacity': 0.8,
      }});
      /* Arrival beacon — expands and fades over the minute after a detection
         is pushed, then the feature drops out of the source entirely. */
      map.addLayer({ id: 'malware-new-ring', type: 'circle', source: 'malware-new', paint: {
        'circle-radius': 8,
        'circle-color': 'transparent',
        'circle-stroke-color': '#FF1744',
        'circle-stroke-width': 2,
        'circle-stroke-opacity': ['interpolate',['linear'],['get','age'], 0,0.9, 1,0],
      }});
      map.addLayer({ id: 'malware-label', type: 'symbol', source: 'malware-nodes', minzoom: 5, layout: {
        'text-field': ['get','malware'], 'text-size': 8, 'text-font': ['JetBrains Mono Bold', 'Open Sans Bold'],
        'text-offset': [0, 1.5], 'text-max-width': 10, 'text-allow-overlap': false,
      }, paint: { 'text-color': '#D32F2F', 'text-halo-color': '#111', 'text-halo-width': 1.5, 'text-opacity': 0.85 }});

      // ── NETWORK INTEL MESH (SDK STYLE) ──
      map.addLayer({ id: 'network-mesh-atmo', type: 'line', source: 'network-mesh', paint: {

        'line-width': ['interpolate',['linear'],['zoom'], 1, 2, 5, 4, 10, 8],
        'line-opacity': 0.08,
        'line-blur': 4,
      }});
      map.addLayer({ id: 'network-mesh-glow', type: 'line', source: 'network-mesh', paint: {

        'line-width': ['interpolate',['linear'],['zoom'], 1, 1, 5, 2, 10, 4],
        'line-opacity': 0.2,
        'line-blur': 1.5,
      }});
      map.addLayer({ id: 'network-mesh-core', type: 'line', source: 'network-mesh', paint: {

        'line-width': ['interpolate',['linear'],['zoom'], 1, 0.2, 5, 0.5, 10, 1.5],
        'line-opacity': 0.4,
      }});

      /* ══ BOTNET C2 INFRASTRUCTURE — one dot per listed server ══
         Feodo Tracker lists where a C2 is hosted and whether it still
         answers. It records no attacker, no victim and no attack, so there is
         nothing here to draw an arc between: a dot at the hosting country,
         coloured by the reported status, is the whole of what is observed. */
      map.addLayer({ id: 'cyber-heads', type: 'circle', source: 'cyber-heads', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,2.5, 5,4, 10,6],
        'circle-color': ['case', ['==', ['get','status'], 'online'], '#FF6D00', '#555555'],
        'circle-opacity': 0.95,
        'circle-stroke-width': 1.5, 'circle-stroke-color': '#333', 'circle-stroke-opacity': 0.9,
      }});
      map.addLayer({ id: 'cyber-labels', type: 'symbol', source: 'cyber-heads', minzoom: 3, layout: {
        'text-field': ['get','malware'], 'text-size': 9, 'text-font': ['JetBrains Mono Bold', 'Open Sans Bold'],
        'text-offset': [0, 1.5], 'text-max-width': 10, 'text-allow-overlap': false,
      }, paint: { 'text-color': '#333333', 'text-halo-color': '#000', 'text-halo-width': 1.5, 'text-opacity': 0.85 }});

      map.addLayer({ id: 'gdelt-dots', type: 'circle', source: 'gdelt', paint: {
        'circle-radius': 4, 'circle-color': '#D32F2F', 'circle-opacity': 0.5, 'circle-stroke-width': 1, 'circle-stroke-color': '#D32F2F', 'circle-stroke-opacity': 0.25,
      }});

      /* ── GDELT 2.0 Events — coloured by CAMEO QuadClass so cooperation and
         conflict are separable at a glance, sized by article volume. ── */
      map.addLayer({ id: 'gdelt-events-dots', type: 'circle', source: 'gdelt-events', paint: {
        'circle-radius': ['interpolate',['linear'],['get','articles'], 1,3, 10,5, 50,8, 200,12],
        'circle-color': ['match',['get','quad'],
          1,'#00E676',   // verbal cooperation
          2,'#00E5FF',   // material cooperation
          3,'#FF9500',   // verbal conflict
          4,'#FF3D3D',   // material conflict
          '#9B978E'],
        'circle-opacity': 0.75,
        'circle-stroke-width': 1,
        'circle-stroke-color': '#000000',
        'circle-stroke-opacity': 0.6,
      }});

      /* ── Cloudflare Radar — internet outages (country-scoped) ── */
      map.addLayer({ id: 'cf-outage-halo', type: 'circle', source: 'cf-outages', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,14, 5,26, 10,40],
        'circle-color': '#FFB300', 'circle-opacity': 0.12, 'circle-blur': 0.9,
      }});
      map.addLayer({ id: 'cf-outage-dots', type: 'circle', source: 'cf-outages', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,4, 5,6, 10,9],
        // Resolved outages read cooler than ongoing ones.
        'circle-color': ['case',['get','ongoing'],'#FFB300','#8B7325'],
        'circle-opacity': 0.9,
        'circle-stroke-width': 1.5, 'circle-stroke-color': '#000000', 'circle-stroke-opacity': 0.7,
      }});
      map.addLayer({ id: 'cf-outage-label', type: 'symbol', source: 'cf-outages', minzoom: 3, layout: {
        'text-field': ['get','country_name'], 'text-size': 9, 'text-font': ['JetBrains Mono Bold', 'Open Sans Bold'],
        'text-offset': [0, 1.4], 'text-max-width': 12, 'text-allow-overlap': false,
      }, paint: { 'text-color': '#FFB300', 'text-halo-color': '#000', 'text-halo-width': 1.5, 'text-opacity': 0.85 }});

      /* ── Cloudflare Radar — layer-3 attack origin share ── */
      map.addLayer({ id: 'cf-attack-dots', type: 'circle', source: 'cf-attacks', paint: {
        'circle-radius': ['interpolate',['linear'],['get','share'], 0,4, 5,9, 20,16, 50,24],
        'circle-color': '#FF3D3D', 'circle-opacity': 0.35, 'circle-blur': 0.3,
        'circle-stroke-width': 1, 'circle-stroke-color': '#FF3D3D', 'circle-stroke-opacity': 0.7,
      }});
      map.addLayer({ id: 'cf-attack-label', type: 'symbol', source: 'cf-attacks', minzoom: 2, layout: {
        'text-field': ['concat',['get','country'],' ',['to-string',['get','share']],'%'],
        'text-size': 9, 'text-font': ['JetBrains Mono Bold', 'Open Sans Bold'],
        'text-offset': [0, 1.6], 'text-allow-overlap': false,
      }, paint: { 'text-color': '#FF6B6B', 'text-halo-color': '#000', 'text-halo-width': 1.5, 'text-opacity': 0.9 }});

      // Weather Events (NASA EONET) — deep violet
      map.addLayer({ id: 'weather-glow', type: 'circle', source: 'weather', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,12, 5,20, 10,30],
        'circle-color': '#7E57C2', 'circle-opacity': 0.08, 'circle-blur': 1,
      }});
      map.addLayer({ id: 'weather-dots', type: 'circle', source: 'weather', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,5, 5,8, 10,14],
        'circle-color': ['match', ['get','icon'], 'cyclone','#7E57C2', 'volcano','#D32F2F', '#7E57C2'],
        'circle-opacity': 0.75,
        'circle-stroke-width': 1.5, 'circle-stroke-color': '#7E57C2', 'circle-stroke-opacity': 0.35,
      }});
      map.addLayer({ id: 'weather-label', type: 'symbol', source: 'weather', layout: {
        'text-field': ['get','title'], 'text-size': 9, 'text-font': ['Open Sans Regular'],
        'text-offset': [0, 2], 'text-max-width': 14, 'text-allow-overlap': false,
      }, paint: { 'text-color': '#7E57C2', 'text-halo-color': '#000', 'text-halo-width': 1, 'text-opacity': 0.8 }});

      // Nuclear Infrastructure — teal / amber risk
      map.addLayer({ id: 'infra-glow', type: 'circle', source: 'infrastructure', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,8, 5,14, 10,22],
        'circle-color': ['case', ['in', 'SEISMIC RISK', ['get', 'status']], '#E65100', '#26A69A'],
        'circle-opacity': 0.08, 'circle-blur': 1,
      }});
      map.addLayer({ id: 'infra-dots', type: 'circle', source: 'infrastructure', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,4, 5,6, 10,10],
        'circle-color': ['case', 
          ['in', 'SEISMIC RISK', ['get', 'status']], '#E65100',
          ['==', ['get','status'], 'Active Conflict Zone'], '#D32F2F', 
          ['in', 'Decommission', ['get', 'status']], '#546E7A', 
          ['==', ['get','status'], 'Under Construction'], '#FFA726', 
          '#26A69A'
        ],
        'circle-opacity': 0.75,
        'circle-stroke-width': 1.5, 'circle-stroke-color': ['case', ['in', 'SEISMIC RISK', ['get', 'status']], '#E65100', '#26A69A'], 'circle-stroke-opacity': 0.35,
      }});
      map.addLayer({ id: 'infra-label', type: 'symbol', source: 'infrastructure', minzoom: 5, layout: {
        'text-field': ['get','name'], 'text-size': 9, 'text-font': ['Open Sans Regular'],
        'text-offset': [0, 2], 'text-max-width': 14, 'text-allow-overlap': false,
      }, paint: { 'text-color': ['case', ['in', 'SEISMIC RISK', ['get', 'status']], '#E65100', '#26A69A'], 'text-halo-color': '#000', 'text-halo-width': 1, 'text-opacity': 0.7 }});

      // Satellites.
      // Every satellite is drawn once, by the custom 3D layer below, at its
      // altitude. These two circle layers are kept defined — the source feeds
      // the 3D layer and other code refers to them — but hidden: drawing the
      // same satellite both flat on the ground and again up at altitude is
      // what made the map read as half 2D and half 3D.
      // Hit-testing is handled by the 3D layer's own GPU pick pass, since
      // queryRenderedFeatures cannot see into a custom WebGL layer.
      map.addLayer({ id: 'sat-glow', type: 'circle', source: 'satellites', layout: { visibility: 'none' }, paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,3, 5,6], 'circle-color': ['get','color'], 'circle-opacity': 0.3, 'circle-blur': 1,
      }});
      map.addLayer({ id: 'sat-dots', type: 'circle', source: 'satellites', layout: { visibility: 'none' }, paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,1.5, 5,3], 'circle-color': ['get','color'], 'circle-opacity': 1.0,
      }});
      // The spacecraft themselves, lifted to their orbit.
      if (!map.getLayer('sat-3d')) {
        satLayerRef.current = createSatelliteLayer('sat-3d');
        map.addLayer(satLayerRef.current as any);
      }

      // Maritime — ports & naval bases — ocean teal
      map.addLayer({ id: 'maritime-glow', type: 'circle', source: 'maritime', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,6, 5,12, 10,20],
        'circle-color': ['match', ['get','type'], 'naval','#D32F2F', 'energy','#E65100', '#26C6DA'],
        'circle-opacity': 0.08, 'circle-blur': 1,
      }});
      map.addLayer({ id: 'maritime-dots', type: 'circle', source: 'maritime', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,3, 5,5, 10,9],
        'circle-color': ['match', ['get','type'], 'naval','#D32F2F', 'energy','#E65100', '#26C6DA'],
        'circle-opacity': 0.8,
        'circle-stroke-width': 1.5, 'circle-stroke-color': ['match', ['get','type'], 'naval','#D32F2F', 'energy','#E65100', '#26C6DA'], 'circle-stroke-opacity': 0.35,
      }});
      map.addLayer({ id: 'maritime-label', type: 'symbol', source: 'maritime', minzoom: 4, layout: {
        'text-field': ['get','name'], 'text-size': 9, 'text-font': ['Open Sans Regular'],
        'text-offset': [0, 1.8], 'text-max-width': 12, 'text-allow-overlap': false,
      }, paint: { 'text-color': '#26C6DA', 'text-halo-color': '#000', 'text-halo-width': 1, 'text-opacity': 0.7 }});

      // Maritime chokepoints — amber threat spectrum
      map.addLayer({ id: 'choke-glow', type: 'circle', source: 'maritime-choke', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,10, 5,18, 10,28],
        'circle-color': '#E65100', 'circle-opacity': 0.1, 'circle-blur': 1,
      }});
      map.addLayer({ id: 'choke-dots', type: 'circle', source: 'maritime-choke', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,4, 5,7, 10,12],
        'circle-color': ['match', ['get','risk'], 'CRITICAL','#D32F2F', 'HIGH','#E65100', 'ELEVATED','#F9A825', '#26A69A'],
        'circle-opacity': 0.85,
        'circle-stroke-width': 1.5, 'circle-stroke-color': '#E65100', 'circle-stroke-opacity': 0.4,
      }});
      map.addLayer({ id: 'choke-label', type: 'symbol', source: 'maritime-choke', minzoom: 3, layout: {
        'text-field': ['get','name'], 'text-size': 10, 'text-font': ['Open Sans Bold'],
        'text-offset': [0, 2], 'text-max-width': 14, 'text-allow-overlap': false,
      }, paint: { 'text-color': '#E65100', 'text-halo-color': '#000', 'text-halo-width': 1, 'text-opacity': 0.9 }});

      // Live News — muted rose
      map.addLayer({ id: 'news-glow', type: 'circle', source: 'live-news', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,8, 5,14, 10,22],
        'circle-color': '#EC407A', 'circle-opacity': 0.08, 'circle-blur': 1,
      }});
      map.addLayer({ id: 'news-dots', type: 'circle', source: 'live-news', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,4, 5,6, 10,10],
        'circle-color': '#EC407A', 'circle-opacity': 0.8,
        'circle-stroke-width': 1.5, 'circle-stroke-color': '#EC407A', 'circle-stroke-opacity': 0.4,
      }});
      map.addLayer({ id: 'news-label', type: 'symbol', source: 'live-news', minzoom: 4, layout: {
        'text-field': ['get','name'], 'text-size': 9, 'text-font': ['Open Sans Regular'],
        'text-offset': [0, 1.8], 'text-max-width': 12, 'text-allow-overlap': false,
      }, paint: { 'text-color': '#EC407A', 'text-halo-color': '#000', 'text-halo-width': 1, 'text-opacity': 0.8 }});

      // Live Alert pins — a report at the place it names, coloured by what it describes
      const alertColor: LayerColor = ['match', ['get','kind'], 'rocket', ALERT_KINDS.rocket.color, 'event', ALERT_KINDS.event.color, ALERT_KINDS.news.color];
      map.addLayer({ id: 'alert-pin-glow', type: 'circle', source: 'alert-pins', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,7, 6,14, 10,22],
        'circle-color': alertColor, 'circle-opacity': 0.16, 'circle-blur': 0.8,
      }});
      map.addLayer({ id: 'alert-pin-dots', type: 'circle', source: 'alert-pins', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,3.5, 6,6, 10,8],
        'circle-color': alertColor,
        // A region is placed less exactly than a town, so it is drawn as a ring.
        'circle-opacity': ['case', ['==', ['get','precision'], 'region'], 0.15, 0.95],
        'circle-stroke-width': 1.5,
        'circle-stroke-color': ['match', ['get','precision'], 'region', alertColor, '#0A0A0A'] as LayerColor,
      }});
      // A report just in, and the pin a popup is open on, each get a ring.
      map.addLayer({ id: 'alert-pin-pulse', type: 'circle', source: 'alert-pins', filter: ['==', ['get','fresh'], true], paint: {
        'circle-radius': 9, 'circle-color': 'transparent',
        'circle-stroke-color': alertColor as never, 'circle-stroke-width': 1.5, 'circle-stroke-opacity': 0.7,
      }});
      map.addLayer({ id: 'alert-pin-selected', type: 'circle', source: 'alert-pins', filter: ['==', ['get','id'], ''], paint: {
        'circle-radius': 13, 'circle-color': 'transparent',
        'circle-stroke-color': '#FFFFFF', 'circle-stroke-width': 1.5, 'circle-stroke-opacity': 0.85,
      }});
      map.addLayer({ id: 'alert-pin-label', type: 'symbol', source: 'alert-pins', minzoom: 5, layout: {
        // "Riyadh ·3" when three reports name the same town.
        'text-field': ['case', ['>', ['get','stack'], 1],
          ['concat', ['get','place_name'], ' ·', ['to-string', ['get','stack']]],
          ['get','place_name']],
        'text-size': 10, 'text-font': ['Open Sans Bold'],
        'text-offset': [0, 1.2], 'text-anchor': 'top', 'text-max-width': 12, 'text-allow-overlap': false,
      }, paint: { 'text-color': alertColor, 'text-halo-color': '#000', 'text-halo-width': 1.2, 'text-opacity': 0.9 }});

      // ══ SCAN TARGETS — Geolocated individual scans ══
      map.addLayer({ id: 'scan-targets-glow', type: 'circle', source: 'scan-targets', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,12, 5,25, 10,40],
        'circle-color': '#D32F2F', 'circle-opacity': 0.15, 'circle-blur': 1,
      }});
      map.addLayer({ id: 'scan-targets-dots', type: 'circle', source: 'scan-targets', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,5, 5,8, 10,12],
        'circle-color': '#D32F2F', 'circle-opacity': 0.9,
        'circle-stroke-width': 1.5, 'circle-stroke-color': '#ECEFF1', 'circle-stroke-opacity': 0.7,
      }});
      map.addLayer({ id: 'scan-targets-label', type: 'symbol', source: 'scan-targets', layout: {
        'text-field': ['get', 'id'], 'text-size': 11, 'text-font': ['Open Sans Bold'],
        'text-offset': [0, 2], 'text-max-width': 14, 'text-allow-overlap': false,
      }, paint: { 'text-color': '#D32F2F', 'text-halo-color': '#000', 'text-halo-width': 1.5, 'text-opacity': 0.9 }});

      // Flight layers (WebGL symbol — GPU rendered, handles 50K+ smooth)
      const flightLayers = [
        { id: 'fl-commercial', src: 'flights', icon: 'plane-cyan' },
        { id: 'fl-private', src: 'private-fl', icon: 'plane-green' },
        { id: 'fl-jets', src: 'jets', icon: 'plane-pink' },
        { id: 'fl-military', src: 'military', icon: 'plane-red' },
      ];
      flightLayers.forEach(l => {
        map.addLayer({ id: l.id, type: 'symbol', source: l.src, layout: {
          'icon-image': l.icon, 'icon-size': ['interpolate',['linear'],['zoom'], 1,0.4, 5,0.7, 10,1],
          'icon-rotate': ['get','heading'], 'icon-rotation-alignment': 'map', 'icon-allow-overlap': true, 'icon-ignore-placement': true,
        }, paint: { 'icon-opacity': 0.85 }});
      });

      // ── COCKPIT MARKER (lib/cockpit) ──
      // The ridden aircraft's own marker: a dedicated source the follow loop
      // moves every frame at the smoothed pose, because the bucket layers only
      // carry the last raw fix — at cruise that sits kilometres behind the camera.
      // ── COCKPIT ROUTE (lib/cockpit-osd) ──
      // The ridden aircraft's route: the track it has actually flown (solid)
      // and the leg ahead to its corroborated destination (dashed), so the
      // pitched view reads as travelling a route, not chasing a dot. The
      // follow loop rewrites this source every frame.
      map.addSource('cockpit-route', { type: 'geojson', data: EMPTY_FC });
      /* A dark casing under both segments, the way the directions lines are
         drawn: at the ride's 76° pitch on the globe a bare 2px line is
         foreshortened to invisibility (proven in a headless render during
         the 2026-10-26 fix round) — the casing and the wider, brighter
         strokes are what make the route read as a route in the FPV frame,
         over the pale day basemap as much as the dark one. */
      map.addLayer({ id: 'cockpit-route-casing', type: 'line', source: 'cockpit-route',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#001014', 'line-width': 7.5, 'line-opacity': 0.55 } });
      map.addLayer({ id: 'cockpit-route-flown', type: 'line', source: 'cockpit-route',
        filter: ['==', ['get', 'seg'], 'flown'],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': 'rgba(255,179,0,0.9)', 'line-width': 3.5 } });
      map.addLayer({ id: 'cockpit-route-ahead', type: 'line', source: 'cockpit-route',
        filter: ['==', ['get', 'seg'], 'ahead'],
        layout: { 'line-cap': 'round' },
        paint: { 'line-color': 'rgba(255,179,0,0.95)', 'line-width': 4, 'line-dasharray': [2, 1.4] } });
      map.addLayer({ id: 'cockpit-route-dest', type: 'circle', source: 'cockpit-route',
        filter: ['==', ['get', 'seg'], 'dest'],
        paint: { 'circle-radius': 8, 'circle-color': 'rgba(255,179,0,0.35)',
          'circle-stroke-width': 2.5, 'circle-stroke-color': '#FFB300' } });

      map.addSource('cockpit-plane', { type: 'geojson', data: EMPTY_FC });
      map.addLayer({ id: 'cockpit-plane-ring', type: 'circle', source: 'cockpit-plane', paint: {
        'circle-radius': 11, 'circle-color': 'rgba(0,229,255,0.07)',
        'circle-stroke-width': 1.5, 'circle-stroke-color': 'rgba(0,229,255,0.55)', 'circle-stroke-opacity': 0.8,
      }});
      map.addLayer({ id: 'cockpit-plane-marker', type: 'symbol', source: 'cockpit-plane', layout: {
        'icon-image': ['get', 'icon'], 'icon-size': 1.05,
        'icon-rotate': ['get', 'heading'], 'icon-rotation-alignment': 'map', 'icon-allow-overlap': true, 'icon-ignore-placement': true,
      }, paint: { 'icon-opacity': 1 }});

      // Route layers are added later (after setMapReady) so they render on top of everything.

      // Balloons (moving entities)
      map.addLayer({ id: 'balloon-dots', type: 'circle', source: 'balloons', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,3, 5,5, 10,7],
        'circle-color': ['get', 'color'],
        'circle-opacity': 0.8,
        'circle-stroke-width': 1, 'circle-stroke-color': '#fff', 'circle-stroke-opacity': 0.5,
      }});
      map.addLayer({ id: 'balloon-label', type: 'symbol', source: 'balloons', minzoom: 4, layout: {
        'text-field': ['get','callsign'], 'text-size': 9, 'text-font': ['Open Sans Regular'],
        'text-offset': [0, 1.2], 'text-max-width': 12, 'text-allow-overlap': false,
      }, paint: { 'text-color': ['get', 'color'], 'text-halo-color': '#000', 'text-halo-width': 1 }});

      // Radiation — violet base, threat spectrum for danger/warning
      map.addLayer({ id: 'rad-glow', type: 'circle', source: 'radiation', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,10, 5,20, 10,40],
        'circle-color': ['match', ['get','status'], 'DANGER','#D32F2F', 'WARNING','#E65100', '#7E57C2'],
        'circle-opacity': 0.12, 'circle-blur': 1,
      }});
      map.addLayer({ id: 'rad-dots', type: 'circle', source: 'radiation', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,4, 5,6, 10,8],
        'circle-color': ['match', ['get','status'], 'DANGER','#D32F2F', 'WARNING','#E65100', '#7E57C2'],
        'circle-opacity': 0.85,
        'circle-stroke-width': 1.5, 'circle-stroke-color': ['match', ['get','status'], 'DANGER','#D32F2F', 'WARNING','#E65100', '#7E57C2'], 'circle-stroke-opacity': 0.35,
      }});
      map.addLayer({ id: 'rad-label', type: 'symbol', source: 'radiation', minzoom: 5, layout: {
        'text-field': ['concat', ['to-string', ['get','reading']], ' nSv/h'], 'text-size': 9, 'text-font': ['Open Sans Bold'],
        'text-offset': [0, 1.5], 'text-allow-overlap': false,
      }, paint: { 'text-color': ['match', ['get','status'], 'DANGER','#D32F2F', 'WARNING','#E65100', '#7E57C2'], 'text-halo-color': '#000', 'text-halo-width': 1 }});

      // ══ OSIRIS SDK — Lattice Intelligence Mesh ══
      // Polybolos Style: Delicate, translucent, steel-blue splined mesh

      // ── SEA domain (Distinct Solid Lines) ──
      // Removed glow to match the clean, diagrammatic look of submarinecablemap.com
      map.addLayer({ id: 'sdk-sea', type: 'line', source: 'sdk-links', filter: ['==',['get','domain'],'SEA'], paint: {
        'line-color': ['coalesce', ['get', 'color'], '#1976D2'], // Single solid color from properties
        'line-width': ['interpolate',['linear'],['zoom'], 1, 0.8, 5, 1.5, 10, 2.5],
        'line-opacity': ['interpolate',['linear'],['zoom'], 1, 0.3, 5, 0.5, 10, 0.7],
      }});

      // ── AIR domain (Steel Gray / Cyan) ──
      map.addLayer({ id: 'sdk-air-atmo', type: 'line', source: 'sdk-links', filter: ['==',['get','domain'],'AIR'], paint: {
        'line-color': '#4DD0E1',
        'line-width': ['interpolate',['linear'],['zoom'], 1, 1.5, 5, 5, 10, 8],
        'line-opacity': 0.04,
        'line-blur': 3,
      }});
      map.addLayer({ id: 'sdk-air-glow', type: 'line', source: 'sdk-links', filter: ['==',['get','domain'],'AIR'], paint: {
        'line-color': '#80DEEA',
        'line-width': ['interpolate',['linear'],['zoom'], 1, 0.8, 5, 2, 10, 4],
        'line-opacity': ['interpolate',['linear'],['zoom'], 1, 0.08, 5, 0.12, 10, 0.18],
        'line-blur': 1,
      }});
      map.addLayer({ id: 'sdk-air', type: 'line', source: 'sdk-links', filter: ['==',['get','domain'],'AIR'], paint: {
        'line-color': '#B2EBF2',
        'line-width': ['interpolate',['linear'],['zoom'], 1, 0.15, 5, 0.6, 10, 1.2],
        'line-opacity': ['interpolate',['linear'],['zoom'], 1, 0.2, 5, 0.35, 10, 0.5],
      }});

      // ── INTEL domain (Deep Steel / Violet) ──
      map.addLayer({ id: 'sdk-intel-atmo', type: 'line', source: 'sdk-links', filter: ['==',['get','domain'],'INTEL'], paint: {
        'line-color': '#7986CB',
        'line-width': ['interpolate',['linear'],['zoom'], 1, 2.5, 5, 7, 10, 12],
        'line-opacity': 0.06,
        'line-blur': 5,
      }});
      map.addLayer({ id: 'sdk-intel-glow', type: 'line', source: 'sdk-links', filter: ['==',['get','domain'],'INTEL'], paint: {
        'line-color': '#9FA8DA',
        'line-width': ['interpolate',['linear'],['zoom'], 1, 1.2, 5, 3, 10, 6],
        'line-opacity': ['interpolate',['linear'],['zoom'], 1, 0.12, 5, 0.18, 10, 0.25],
        'line-blur': 2,
      }});
      map.addLayer({ id: 'sdk-intel', type: 'line', source: 'sdk-links', filter: ['==',['get','domain'],'INTEL'], paint: {
        'line-color': '#C5CAE9',
        'line-width': ['interpolate',['linear'],['zoom'], 1, 0.3, 5, 1, 10, 2],
        'line-opacity': ['interpolate',['linear'],['zoom'], 1, 0.3, 5, 0.45, 10, 0.7],
      }});

      // Maritime Ships (moving entities) — ocean teal family
      map.addLayer({ id: 'ship-dots', type: 'circle', source: 'maritime-ships', paint: {
        'circle-radius': ['interpolate',['linear'],['zoom'], 1,2, 5,4, 10,6],
        'circle-color': ['match', ['get','type'], 'military','#D32F2F', 'tanker','#E65100', 'cargo','#26C6DA', '#B0BEC5'],
        'circle-opacity': 0.75,
      }});
      map.addLayer({ id: 'ship-label', type: 'symbol', source: 'maritime-ships', minzoom: 5, layout: {
        'text-field': ['get','name'], 'text-size': 9, 'text-font': ['Open Sans Regular'],
        'text-offset': [0, 1.2], 'text-allow-overlap': false,
      }, paint: { 'text-color': ['match', ['get','type'], 'military','#D32F2F', 'tanker','#E65100', 'cargo','#26C6DA', '#B0BEC5'], 'text-halo-color': '#000', 'text-halo-width': 1 }});


      setMapReady(true);
      // 'load' means the style parsed; 'idle' means the tiles are drawn.
      // The splash waits for the second, so it lifts onto a finished globe.
      map.once('idle', () => onReadyRef.current?.());
      // Dev-only handle. The map is otherwise unreachable from the console,
      // which makes interaction bugs guesswork rather than diagnosis.
      if (process.env.NODE_ENV === 'development') (window as any).__osirisMap = map;
    });

    // Events
    let lastMove = 0;
    map.on('mousemove', e => {
      const now = Date.now();
      if (now - lastMove > 100) {
        lastMove = now;
        onMouseCoords?.({ lat: e.lngLat.lat, lng: e.lngLat.lng });
      }
    });
    /* The region dossier opens on a double right-click: two within
       DOUBLE_RIGHT_MS and a few pixels of each other. A single right-click
       was too easy to make by accident — it opened a panel and set off a
       place lookup and a country's worth of Wikidata requests. A touch
       long-press is already deliberate, so on a phone one still opens it;
       asking for two there would make it all but unreachable. */
    let lastRightClick: { at: number; x: number; y: number } | null = null;
    map.on('contextmenu', e => {
      e.preventDefault();
      const open = () => onRightClick?.({ lat: e.lngLat.lat, lng: e.lngLat.lng });
      if ((e.originalEvent as PointerEvent).pointerType === 'touch') { open(); return; }

      const now = performance.now();
      const { x, y } = e.point;
      const isSecond = lastRightClick !== null
        && now - lastRightClick.at < DOUBLE_RIGHT_MS
        && Math.hypot(x - lastRightClick.x, y - lastRightClick.y) < DOUBLE_RIGHT_SLOP_PX;
      if (isSecond) {
        lastRightClick = null;
        open();
      } else {
        lastRightClick = { at: now, x, y };
      }
    });
    const reportViewState = () => { if (cockpitActiveRef.current) return; const c = map.getCenter(); onViewStateChange?.({ zoom: map.getZoom(), latitude: c.lat, longitude: c.lng, bearing: map.getBearing(), pitch: map.getPitch() }); };
    map.on('load', reportViewState);
    map.on('moveend', reportViewState);
    // Lightweight settled-view diagnostics for camera/terrain regressions.
    const reportCamera = () => {
      const center = map.getCenter();
      container.dataset.mapCamera = JSON.stringify({ zoom: map.getZoom(), pitch: map.getPitch(), bearing: map.getBearing(), lat: center.lat, lng: center.lng });
    };
    map.on('load', reportCamera);
    map.on('moveend', reportCamera);
    map.on('idle', reportCamera);
    reportCamera();

    /* ── CAMERA GHOSTING (lib/camera-ghosting) ──
       While the map moves, or sits wider than a city, the camera dots ghost;
       settled at city zoom or deeper, they populate. "Settled" is the app's
       own signal — the moveend view the page records — plus a short stillness
       window before the fade-in, so a pan ending mid-gesture doesn't flash
       full strength between moves. The fade itself is MapLibre's paint
       transition, re-aimed per direction: ghosting is quick, arriving is slow. */
    let ghostSettleTimer: ReturnType<typeof setTimeout> | null = null;
    const applyCameraGhost = (state: CameraGhostState, instant = false) => {
      cameraGhostRef.current = state;
      if (!map.getLayer('cctv-dots')) return;
      const paint = cameraGhostPaint(theme, state);
      const duration = instant ? 0 : cameraGhostFadeMs(state);
      type GhostPaintProp = 'circle-opacity' | 'circle-stroke-opacity' | 'text-opacity';
      const set = (layer: string, prop: GhostPaintProp, value: number) => {
        try {
          map.setPaintProperty(layer, `${prop}-transition`, { duration, delay: 0 });
          map.setPaintProperty(layer, prop, value);
        } catch { /* style not settled */ }
      };
      if (map.getLayer('cctv-glow')) set('cctv-glow', 'circle-opacity', paint.glow);
      set('cctv-dots', 'circle-opacity', paint.dots);
      set('cctv-dots', 'circle-stroke-opacity', paint.stroke);
      if (map.getLayer('cctv-label')) set('cctv-label', 'text-opacity', paint.label);
    };
    map.on('movestart', () => {
      if (ghostSettleTimer) { clearTimeout(ghostSettleTimer); ghostSettleTimer = null; }
      applyCameraGhost('ghost');
    });
    map.on('moveend', () => {
      if (ghostSettleTimer) clearTimeout(ghostSettleTimer);
      ghostSettleTimer = setTimeout(() => {
        ghostSettleTimer = null;
        applyCameraGhost(cameraGhostState({ zoom: map.getZoom(), settled: true }));
      }, CAMERA_SETTLE_MS);
    });
    /* The opening view is the globe, so the first paint is already ghosted —
       set it without a fade rather than fading out under the splash. Registered
       after the layer-adding load handler above, so the layers exist by now. */
    map.on('load', () => applyCameraGhost(cameraGhostState({ zoom: map.getZoom(), settled: true }), true));

    // ── POPUP HELPER ──
    const popup = (coords: any, html: string) => {
      if (!mapPopupsAllowed(cockpitActiveRef.current)) { popupRef.current?.remove(); return; }
      popupRef.current?.remove();
      popupRef.current = new maplibregl.Popup({ closeButton: true, maxWidth: '420px', offset: 14 }).setLngLat(coords).setHTML(html).addTo(map);
    };
    const pStyle = `background:rgba(12,14,26,0.95);backdrop-filter:blur(16px);border-radius:10px;padding:16px;font-family:'JetBrains Mono',monospace;`;
    const linkStyle = `display:inline-block;margin-top:8px;padding:5px 12px;font-size:10px;letter-spacing:0.12em;text-decoration:none;border-radius:5px;font-family:'JetBrains Mono',monospace;`;

    // ── XSS PROTECTION HELPERS ──
    const htmlEsc = (s: any): string => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
    const idSafe = (s: any): string => String(s ?? '').replace(/[^a-zA-Z0-9_\.\-]/g, '');
    // A value made safe to sit inside a single-quoted JS string in an inline
    // handler: backslash and quote escaped, `<` hex-escaped so the string can
    // never close the tag it lives in.
    const jsStr = (s: any): string => String(s ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/</g, '\\x3c');
    // An http(s) link, escaped and ready for an href or src attribute: a quote
    // in a feed's URL would otherwise close the attribute and open a handler.
    const urlSafe = (s: any): string => { const u = String(s ?? ''); return /^https?:\/\//i.test(u) ? htmlEsc(u) : '#'; };

    const formatTime = (iso: string | null) => {
      if (!iso) return '—';
      try {
        const d = new Date(iso);
        return d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false, timeZoneName: 'short' });
      } catch { return '—'; }
    };

    // ── Flights (with FlightAware + ADS-B Exchange links + ROUTE VISUALIZATION) ──
    // The builder stands alone so a shared-link target can open the very
    // same popup without a click (focusPopupRef, registered further down).
    const showFlightPopup = (p: any, coords: any) => {
        const cs = (p.callsign||'').trim();

        // Show initial popup immediately (without route data)
        const routeLoadingId = `route-info-${Date.now()}`;
        popup(coords, `<div style="${pStyle}border:1px solid rgba(255,255,255,0.08);">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
            <span style="color:#E8E6E0;font-size:15px;font-weight:700;letter-spacing:0.08em;">${htmlEsc(cs)}</span>
            <span style="color:#5C5A54;font-size:10px;">${htmlEsc(p.icao24||'')}</span>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;font-size:11px;">
            <div><span style="color:#5C5A54;font-size:9px;">MODEL</span><br/><span style="color:#B0BEC5;">${htmlEsc(p.model||'—')}</span></div>
            <div><span style="color:#5C5A54;font-size:9px;">ALT</span><br/><span style="color:#B0BEC5;">${p.alt?Math.round(p.alt)+'m':'—'}</span></div>
            <div><span style="color:#5C5A54;font-size:9px;">SPEED</span><br/><span style="color:#B0BEC5;">${p.speed_knots||'—'}kt</span></div>
            <div><span style="color:#5C5A54;font-size:9px;">HDG</span><br/><span style="color:#B0BEC5;">${Math.round(p.heading||0)}°</span></div>
            <div><span style="color:#5C5A54;font-size:9px;">REG</span><br/><span style="color:#B0BEC5;">${htmlEsc(p.registration||'—')}</span></div>
            <div><span style="color:#5C5A54;font-size:9px;">POS</span><br/><span style="color:#B0BEC5;">${coords[1].toFixed(2)},${coords[0].toFixed(2)}</span></div>
          </div>
          <div id="ac-${idSafe(p.icao24||'')}" style="margin-top:8px;padding-top:8px;border-top:1px solid rgba(255,255,255,0.06);">
            <span style="color:#5C5A54;font-size:9px;letter-spacing:0.1em;">IDENTIFYING AIRFRAME…</span>
          </div>
          <button onclick="window.osirisWatchFlight && window.osirisWatchFlight({ icao24: '${idSafe(p.icao24||'')}', callsign: '${idSafe(cs)}' })" style="width:100%;margin-top:8px;padding:6px 12px;background:rgba(0,229,255,0.10);border:1px solid rgba(0,229,255,0.35);color:#7FE9FF;font-family:'JetBrains Mono',monospace;font-size:9px;font-weight:bold;letter-spacing:0.1em;border-radius:4px;cursor:pointer;">+ WATCH THIS AIRCRAFT</button>
          <button onclick="window.osirisRideFlight && window.osirisRideFlight({ icao24: '${idSafe(p.icao24||'')}', callsign: '${idSafe(cs)}' })" style="width:100%;margin-top:6px;padding:6px 12px;background:rgba(255,176,0,0.10);border:1px solid rgba(255,176,0,0.40);color:#FFC46B;font-family:'JetBrains Mono',monospace;font-size:9px;font-weight:bold;letter-spacing:0.1em;border-radius:4px;cursor:pointer;">RIDE IN THE COCKPIT</button>
          <button onclick="window.osirisShareFlight && window.osirisShareFlight({ icao24: '${idSafe(p.icao24||'')}', callsign: '${idSafe(cs)}', lat: ${coords[1]}, lng: ${coords[0]} })" style="width:100%;margin-top:6px;padding:6px 12px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.20);color:#B0BEC5;font-family:'JetBrains Mono',monospace;font-size:9px;font-weight:bold;letter-spacing:0.1em;border-radius:4px;cursor:pointer;">SHARE THIS FLIGHT</button>
          <div id="${routeLoadingId}" style="margin-top:8px;padding:6px;border-top:1px solid rgba(255,255,255,0.06);text-align:center;">
            <span style="color:#5C5A54;font-size:9px;letter-spacing:0.1em;">RESOLVING ROUTE…</span>
          </div>
          <div style="margin-top:8px;display:flex;gap:4px;flex-wrap:wrap;">
            <a href="https://www.flightaware.com/live/flight/${encodeURIComponent(cs)}" target="_blank" style="${linkStyle}color:#78909C;border:1px solid rgba(255,255,255,0.1);background:rgba(255,255,255,0.03);">FLIGHTAWARE</a>
            <a href="https://globe.adsbexchange.com/?icao=${encodeURIComponent(p.icao24||'')}" target="_blank" style="${linkStyle}color:#78909C;border:1px solid rgba(255,255,255,0.1);background:rgba(255,255,255,0.03);">ADS-B</a>
            <a href="https://www.radarbox.com/data/flights/${encodeURIComponent(cs)}" target="_blank" style="${linkStyle}color:#78909C;border:1px solid rgba(255,255,255,0.1);background:rgba(255,255,255,0.03);">RADARBOX</a>
            <a href="https://www.flightradar24.com/data/flights/${encodeURIComponent(cs)}" target="_blank" style="${linkStyle}color:#78909C;border:1px solid rgba(255,255,255,0.1);background:rgba(255,255,255,0.03);">FLIGHTRADAR24</a>
          </div>
        </div>`);

        // The transponder only reports a type code (often nothing at all), so
        // resolve the real manufacturer/model and registration out of band.
        if (p.icao24) {
          fetch(`/api/aircraft?icao24=${encodeURIComponent(p.icao24)}`)
            .then(r => (r.ok ? r.json() : null))
            .then((d) => {
              const el = document.getElementById(`ac-${p.icao24}`);
              if (!el || !d || d.error) {
                if (el) el.innerHTML = '<span style="color:#5C5A54;font-size:9px;">AIRFRAME NOT IN REGISTRY</span>';
                return;
              }
              const bits = [d.registration, d.typeCode, d.operator].filter(Boolean)
                .map((x: string) => htmlEsc(String(x))).join(' · ');
              el.innerHTML =
                `<div style="color:#E8E6E0;font-size:11px;line-height:1.35;">${htmlEsc(d.model || 'Unidentified type')}</div>` +
                (bits ? `<div style="color:#78909C;font-size:9px;margin-top:2px;">${bits}</div>` : '');
            })
            .catch(() => {});
        }

        // Resolve origin/destination for the readout only. The line this used
        // to draw was a straight hop between two airports, which is not the
        // path flown — watched aircraft draw their real reported track instead.
        const cleanCallsign = cs.replace(/\s+/g, '');
        const routeParams = new URLSearchParams({
          callsign: cleanCallsign,
          icao24: p.icao24 || '',
          lat: String(coords[1]),
          lng: String(coords[0]),
          speed: String(p.speed_knots || 0),
        });
        fetch(`/api/flight-route?${routeParams}`)
          .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
          .then(routeData => {
            const el = document.getElementById(routeLoadingId);
            if (!el) return;
            if (routeData.found && routeData.origin && routeData.destination) {
              const depTime = formatTime(routeData.departureTime);
              const arrTime = formatTime(routeData.arrivalTime);
              const pct = Math.round((routeData.progress || 0) * 100);
              const distKm = routeData.totalDistanceKm || 0;
              el.innerHTML = `
                <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px;">
                  <div><span style="color:#5C5A54;font-size:8px;">FROM</span><br/><span style="color:#E8E6E0;font-size:13px;font-weight:700;">${htmlEsc(routeData.origin.iata || routeData.origin.icao)}</span> <span style="color:#5C5A54;font-size:9px;">${htmlEsc(routeData.origin.city)}</span></div>
                  <span style="color:#5C5A54;font-size:11px;">&rarr;</span>
                  <div style="text-align:right;"><span style="color:#5C5A54;font-size:8px;">TO</span><br/><span style="color:#E8E6E0;font-size:13px;font-weight:700;">${htmlEsc(routeData.destination.iata || routeData.destination.icao)}</span> <span style="color:#5C5A54;font-size:9px;">${htmlEsc(routeData.destination.city)}</span></div>
                </div>
                <div style="height:2px;background:rgba(255,255,255,0.06);border-radius:1px;margin:6px 0;"><div style="width:${pct}%;height:100%;background:rgba(255,255,255,0.35);border-radius:1px;"></div></div>
                <div style="display:flex;justify-content:space-between;font-size:10px;color:#78909C;">
                  <span>DEP ${depTime}</span>
                  <span>${pct}% &middot; ${distKm.toLocaleString()}km</span>
                  <span>ARR ${arrTime}</span>
                </div>
              `;
            } else {
              el.innerHTML = `<span style="color:#5C5A54;font-size:9px;">NO SCHEDULED ROUTE</span>`;
            }
          })
          .catch(() => {
            const el = document.getElementById(routeLoadingId);
            if (el) el.innerHTML = `<span style="color:#5C5A54;font-size:9px;">ROUTE UNAVAILABLE</span>`;
          });
    };
    ['fl-commercial','fl-private','fl-jets','fl-military'].forEach(layer => {
      map.on('click', layer, e => {
        if (cockpitActiveRef.current) return; // a ride owns the screen — no popup over the FPV view
        if (!e.features?.length) return;
        showFlightPopup(e.features[0].properties as any, (e.features[0].geometry as any).coordinates);
      });
      map.on('mouseenter', layer, () => { map.getCanvas().style.cursor = 'pointer'; });
      map.on('mouseleave', layer, () => { map.getCanvas().style.cursor = ''; });
    });

    // ── CCTV (opens CameraViewer panel) ──
    map.on('click', 'cctv-dots', e => {
      if (!e.features?.length) return;
      const p = e.features[0].properties as any;
      const coords = (e.features[0].geometry as any).coordinates;
      // Emit the camera data so the CameraViewer opens
      onEntityClick?.({
        type: 'cctv',
        id: p.id,
        name: p.name,
        city: p.city,
        country: p.country,
        source: p.source,
        feed_url: p.feed_url,
        stream_url: p.stream_url,
        stream_type: p.stream_type,
        stream_code: p.stream_code,
        external_url: p.external_url,
        lat: coords[1],
        lng: coords[0],
      });
      // Also fly to the camera
      map.flyTo({ center: coords, zoom: Math.max(map.getZoom(), 13), duration: 1000 });
    });

    // ── Earthquakes (with USGS link) ──
    map.on('click', 'eq-circles', e => {
      if (!e.features?.length) return;
      const p = e.features[0].properties as any;
      const coords = (e.features[0].geometry as any).coordinates;
      popup(coords, `<div style="${pStyle}border:1px solid rgba(255,149,0,0.3);">
        <div style="color:#FF9500;font-size:14px;font-weight:700;margin-bottom:4px;">M${p.magnitude} EARTHQUAKE</div>
        <div style="font-size:9px;color:#E8E6E0;margin-bottom:8px;">${htmlEsc(p.place||'Unknown location')}</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;font-size:9px;">
          <div><span style="color:#5C5A54;">DEPTH</span><br/><span style="color:#E8E6E0;">${p.depth||'—'}km</span></div>
          <div><span style="color:#5C5A54;">COORDS</span><br/><span style="color:#E8E6E0;">${coords[1].toFixed(3)}, ${coords[0].toFixed(3)}</span></div>
        </div>
        <a href="${p.source === 'NIGGG-BAS' ? 'https://ndc.niggg.bas.bg/' : `https://earthquake.usgs.gov/earthquakes/eventpage/${encodeURIComponent(p.id||'')}`}" target="_blank" style="${linkStyle}color:#FF9500;border:1px solid rgba(255,149,0,0.4);background:rgba(255,149,0,0.1);">📊 ${p.source === 'NIGGG-BAS' ? 'NIGGG-BAS' : 'USGS DETAILS'}</a>
      </div>`);
    });

    // ── Satellites (SatNOGS powered) ──

    // Satellites are picked on the GPU: the pick pass runs the same vertex
    // shader as the visible one, so the target is always exactly where the
    // marker was drawn — including its altitude. A ground-projected hit test
    // would put the target under the satellite instead of on it.
    map.on('click', e => {
      const layer = satLayerRef.current;
      if (!layer) return;
      // Defer to any layer that has its own click handler, so a camera or an
      // aircraft under the cursor is not stolen by a satellite behind it.
      // Only those layers count: querying every feature matches the basemap
      // land and water fills at essentially any point on the globe, which
      // made this bail out every single time.
      const hits = map.queryRenderedFeatures(e.point);
      if (hits.some(f => f.layer?.id && CLICKABLE_LAYERS.has(f.layer.id))) return;
      // An OI arc or point is picked on the GPU too, and it is in front: the click is OI's.
      if (oiGlobeRef.current?.hit(e.point)) return;
      const idx = layer.pick(e.point.x, e.point.y);
      const p = idx == null ? null : satRowsRef.current[idx];
      // Clicking past every satellite is how a selection is dismissed, so an
      // empty click has to clear the ring and the track rather than leave them
      // lit over nothing.
      if (idx == null || !p) { clearSat(); return; }

      selectSatelliteAt(idx);
    });

    // The cursor should say a satellite is clickable, like every other layer.
    // Picking re-renders the entire catalogue and reads back from the GPU.
    // Keep that work out of camera gestures and limit hover checks to 10/sec.
    // Click selection above remains immediate and full precision.
    let hoverFrame = 0;
    let lastHoverPick = -Infinity;
    map.on('mousemove', e => {
      const layer = satLayerRef.current;
      if (!layer || hoverFrame || map.isMoving() || performance.now() - lastHoverPick < 100) return;
      hoverFrame = requestAnimationFrame(() => {
        hoverFrame = 0;
        if (map.isMoving()) return;
        const canvas = map.getCanvas();
        // Never fight another layer that has already claimed the cursor.
        if (canvas.style.cursor && canvas.style.cursor !== 'pointer') return;
        lastHoverPick = performance.now();
        const over = layer.pick(e.point.x, e.point.y) != null;
        if (over) canvas.style.cursor = 'pointer';
        else if (canvas.style.cursor === 'pointer') canvas.style.cursor = '';
      });
    });

    // ── Fires (with NASA FIRMS link) ──
    map.on('click', 'fires-heat', e => {
      if (!e.features?.length) return;
      const p = e.features[0].properties as any;
      const coords = (e.features[0].geometry as any).coordinates;
      popup(coords, `<div style="${pStyle}border:1px solid rgba(255,107,0,0.3);">
        <div style="color:#FF6B00;font-size:12px;font-weight:700;margin-bottom:6px;">🔥 ACTIVE FIRE DETECTED</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;font-size:9px;margin-bottom:8px;">
          <div><span style="color:#5C5A54;">BRIGHTNESS</span><br/><span style="color:#FF6B00;">${p.brightness||'—'}K</span></div>
          <div><span style="color:#5C5A54;">COORDS</span><br/><span style="color:#E8E6E0;">${coords[1].toFixed(3)}°, ${coords[0].toFixed(3)}°</span></div>
        </div>
        <a href="https://firms.modaps.eosdis.nasa.gov/map/#d:24hrs;l:noaa20-viirs,viirs,modis_a,modis_t;@${coords[0]},${coords[1]},10z" target="_blank" style="${linkStyle}color:#FF6B00;border:1px solid rgba(255,107,0,0.4);background:rgba(255,107,0,0.1);">🛰️ NASA FIRMS MAP</a>
      </div>`);
    });

    // ── Malware Threats (Abuse.ch) ──
    map.on('click', 'malware-dots', e => {
      if (!e.features?.length) return;
      const p = e.features[0].properties as any;
      const coords = (e.features[0].geometry as any).coordinates;
      const tType = (p.threat_type || 'malware').replace(/_/g, ' ').toUpperCase();
      const statusColor = p.status === 'online' ? '#39FF14' : '#FF1744';
      const place = [p.city, p.country].filter(Boolean).join(', ') || 'UNKNOWN';
      const host = p.as_name ? `AS${p.asn} ${p.as_name}` : '';
      const urls = Number(p.url_count) || 1;
      // Every field below is observed. Where the old popup linked to a generic
      // browse page, this links to the specific URLhaus report behind the node.
      const ref = urlSafe(p.reference);

      popup(coords, `<div style="${pStyle}border:1px solid rgba(255,23,68,0.4);box-shadow:inset 0 0 12px rgba(255,23,68,0.1);min-width:250px;">
        <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid rgba(255,23,68,0.3);padding-bottom:6px;margin-bottom:8px;">
          <div style="color:#FF1744;font-size:12px;font-weight:700;letter-spacing:0.1em;text-shadow:0 0 4px rgba(255,23,68,0.5);">[ ${htmlEsc(tType)} ]</div>
          <div style="color:#5C5A54;font-size:9px;">${htmlEsc(place)}</div>
        </div>
        <div style="color:#E8E6E0;font-size:11px;font-weight:bold;margin-bottom:2px;">${htmlEsc(p.malware || 'Unclassified payload')}</div>
        ${host ? `<div style="color:#5C5A54;font-size:9px;margin-bottom:10px;">${htmlEsc(host)}</div>` : '<div style="margin-bottom:10px;"></div>'}
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;font-size:9px;margin-bottom:8px;background:rgba(0,0,0,0.3);padding:6px;border-radius:4px;">
          <div><span style="color:#5C5A54;">HOST</span><br/><span style="color:#00E5FF;font-family:monospace;">${htmlEsc(p.ip)}:${htmlEsc(String(p.port ?? 0))}</span></div>
          <div><span style="color:#5C5A54;">STATUS</span><br/><span style="color:${statusColor};">${htmlEsc((p.status||'unknown').toUpperCase())}</span></div>
          <div><span style="color:#5C5A54;">LIVE URLS</span><br/><span style="color:#E8E6E0;">${urls}</span></div>
          <div><span style="color:#5C5A54;">LAST REPORT</span><br/><span style="color:#E8E6E0;">${htmlEsc((p.last_seen || '').split(' ')[0] || '—')}</span></div>
        </div>
        <div style="color:#5C5A54;font-size:9px;margin-bottom:10px;">First seen ${htmlEsc((p.first_seen || '').split(' ')[0] || '—')}${p.reporter ? ` · reported by ${htmlEsc(p.reporter)}` : ''}</div>
        <div style="display:flex;gap:6px;">
          ${ref ? `<a href="${ref}" target="_blank" style="${linkStyle}flex:1;text-align:center;color:#E8E6E0;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.05);">URLHAUS REPORT ↗</a>` : ''}
        </div>
      </div>`);
    });


    // ── GDELT 2.0 Events ──
    const QUAD_COLOR: Record<string, string> = { '1': '#00E676', '2': '#00E5FF', '3': '#FF9500', '4': '#FF3D3D' };
    map.on('click', 'gdelt-events-dots', e => {
      if (!e.features?.length) return;
      const p = e.features[0].properties as any;
      const coords = (e.features[0].geometry as any).coordinates;
      const accent = QUAD_COLOR[String(p.quad)] ?? '#9B978E';
      const src = urlSafe(p.url);
      const tone = Number(p.tone);
      popup(coords, `
      <div style="${pStyle}border:1px solid ${accent}66;min-width:250px;">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">
          <span style="width:7px;height:7px;border-radius:50%;background:${accent};box-shadow:0 0 8px ${accent};"></span>
          <span style="color:${accent};font-size:10px;font-weight:700;letter-spacing:0.15em;">${htmlEsc(p.quad_label)}</span>
        </div>
        <div style="color:#E8E6E0;font-size:12px;font-weight:700;margin-bottom:8px;">${htmlEsc(p.name)}</div>
        <div style="display:grid;grid-template-columns:auto 1fr;gap:3px 10px;font-size:10px;color:#9B978E;">
          <span style="opacity:0.6;">Goldstein</span><span style="color:${Number(p.goldstein) < 0 ? '#FF3D3D' : '#00E676'};">${htmlEsc(p.goldstein)}</span>
          <span style="opacity:0.6;">Avg tone</span><span style="color:${tone < 0 ? '#FF9500' : '#00E676'};">${htmlEsc(p.tone)}</span>
          <span style="opacity:0.6;">Articles</span><span style="color:#E8E6E0;">${htmlEsc(p.articles)}</span>
          <span style="opacity:0.6;">Country</span><span style="color:#E8E6E0;">${htmlEsc(p.country || '—')}</span>
        </div>
        <div style="margin-top:8px;font-size:9px;color:#5C5A54;">GDELT 2.0 · ${htmlEsc(String(p.date).slice(0, 16).replace('T', ' '))}Z</div>
        ${src !== '#' ? `<a href="${src}" target="_blank" rel="noopener noreferrer" style="${linkStyle}color:${accent};border:1px solid ${accent}66;background:${accent}1a;">SOURCE ARTICLE</a>` : ''}
      </div>`);
    });

    // ── Cloudflare Radar: internet outage ──
    map.on('click', 'cf-outage-dots', e => {
      if (!e.features?.length) return;
      const p = e.features[0].properties as any;
      const coords = (e.features[0].geometry as any).coordinates;
      // MapLibre serialises feature properties, so booleans can arrive as strings.
      const ongoing = p.ongoing === true || p.ongoing === 'true';
      const accent = ongoing ? '#FFB300' : '#8B7325';
      const src = urlSafe(p.url);
      popup(coords, `
      <div style="${pStyle}border:1px solid ${accent}66;min-width:250px;">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">
          <span style="width:7px;height:7px;border-radius:50%;background:${accent};box-shadow:0 0 8px ${accent};"></span>
          <span style="color:${accent};font-size:10px;font-weight:700;letter-spacing:0.15em;">
            ${ongoing ? 'ONGOING OUTAGE' : 'RESOLVED OUTAGE'}
          </span>
        </div>
        <div style="color:#E8E6E0;font-size:12px;font-weight:700;margin-bottom:8px;">${htmlEsc(p.country_name)}</div>
        ${p.description ? `<div style="color:#9B978E;font-size:10px;line-height:1.6;margin-bottom:8px;">${htmlEsc(p.description)}</div>` : ''}
        <div style="display:grid;grid-template-columns:auto 1fr;gap:3px 10px;font-size:10px;color:#9B978E;">
          <span style="opacity:0.6;">Cause</span><span style="color:#E8E6E0;">${htmlEsc(p.cause || 'Unspecified')}</span>
          <span style="opacity:0.6;">Scope</span><span style="color:#E8E6E0;">${htmlEsc(p.scope || 'Nationwide')}</span>
          <span style="opacity:0.6;">Started</span><span style="color:#E8E6E0;">${htmlEsc(String(p.start).slice(0, 16).replace('T', ' '))}</span>
          ${p.end ? `<span style="opacity:0.6;">Ended</span><span style="color:#E8E6E0;">${htmlEsc(String(p.end).slice(0, 16).replace('T', ' '))}</span>` : ''}
        </div>
        <div style="margin-top:8px;font-size:9px;color:#5C5A54;">Cloudflare Radar</div>
        ${src !== '#' ? `<a href="${src}" target="_blank" rel="noopener noreferrer" style="${linkStyle}color:${accent};border:1px solid ${accent}66;background:${accent}1a;">RADAR DETAIL</a>` : ''}
      </div>`);
    });

    // ── Cloudflare Radar: attack origin share ──
    map.on('click', 'cf-attack-dots', e => {
      if (!e.features?.length) return;
      const p = e.features[0].properties as any;
      const coords = (e.features[0].geometry as any).coordinates;
      popup(coords, `
      <div style="${pStyle}border:1px solid rgba(255,61,61,0.4);min-width:230px;">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">
          <span style="width:7px;height:7px;border-radius:50%;background:#FF3D3D;box-shadow:0 0 8px #FF3D3D;"></span>
          <span style="color:#FF3D3D;font-size:10px;font-weight:700;letter-spacing:0.15em;">L3 ATTACK ORIGIN</span>
        </div>
        <div style="color:#E8E6E0;font-size:12px;font-weight:700;margin-bottom:8px;">${htmlEsc(p.country_name)}</div>
        <div style="display:grid;grid-template-columns:auto 1fr;gap:3px 10px;font-size:10px;color:#9B978E;">
          <span style="opacity:0.6;">Share</span><span style="color:#FF6B6B;font-weight:700;">${htmlEsc(p.share)}%</span>
          <span style="opacity:0.6;">Code</span><span style="color:#E8E6E0;">${htmlEsc(p.country)}</span>
        </div>
        <div style="margin-top:8px;font-size:9px;color:#5C5A54;line-height:1.5;">
          Share of observed layer-3 attack traffic by origin · Cloudflare Radar
        </div>
      </div>`);
    });

    // ── GDELT Conflicts (with source article) ──
    map.on('click', 'gdelt-dots', e => {
      if (!e.features?.length) return;
      const p = e.features[0].properties as any;
      const coords = (e.features[0].geometry as any).coordinates;
      
      // These are GDACS alerts and each one carries its own report URL. This
      // used to guess a Liveuamap regional war map from the coordinates
      // instead, which sent every event outside the six hardcoded boxes — all
      // of the Americas, Asia and Oceania among them — to the Ukraine map.
      const src = urlSafe(p.url);
      // GDACS is a natural-disaster feed. Every event here was headed
      // "CONFLICT EVENT" — on a live sample that mislabelled 342 of 369
      // events, nearly all of them wildfires.
      const KIND: Record<string, [string, string]> = {
        earthquake: ['🌐 EARTHQUAKE',   '#FF9500'],
        wildfire:   ['🔥 WILDFIRE',     '#FF6B1A'],
        flood:      ['🌊 FLOOD',        '#00B0FF'],
        weather:    ['🌀 TROPICAL CYCLONE', '#00E5FF'],
        volcano:    ['🌋 VOLCANO',      '#FF3D3D'],
        drought:    ['☀️ DROUGHT',      '#FFD500'],
      };
      const [kindLabel, kindColor] = KIND[String(p.kind)] ?? ['⚠️ GLOBAL INCIDENT', '#FF3D3D'];

      popup(coords, `<div style="${pStyle}border:1px solid ${kindColor}4d;">
        <div style="color:${kindColor};font-size:12px;font-weight:700;margin-bottom:6px;">${kindLabel}</div>
        <div style="font-size:9px;color:#E8E6E0;margin-bottom:8px;line-height:1.4;">${htmlEsc(p.name||'Unclassified incident')}</div>
        ${src !== '#' ? `<a href="${src}" target="_blank" rel="noopener noreferrer" style="${linkStyle}flex:1;text-align:center;color:${kindColor};border:1px solid ${kindColor}66;background:${kindColor}26;display:inline-block;width:100%;box-sizing:border-box;margin-top:4px;">[ OPEN SOURCE ↗ ]</a>` : ''}
      </div>`);
    });

    // ── OSIRIS SDK link click ──
    const SDK_SOURCE_URLS: Record<string, string> = {
      'AIS Maritime': 'https://www.marinetraffic.com',
      'AIS Stream': 'https://aisstream.io',
      'AIS → Lattice': 'https://aisstream.io',
      'ADS-B / OpenSky': 'https://opensky-network.org',
      'ADS-B → Lattice': 'https://opensky-network.org',
      'Naval Intelligence': 'https://www.odni.gov',
    };
    ['sdk-sea','sdk-sea-glow','sdk-air','sdk-air-glow','sdk-intel','sdk-intel-glow'].forEach(layer => {
      map.on('click', layer, e => {
        if (!e.features?.length) return;
        const p = e.features[0].properties as any;
        const coords = e.lngLat;
        const srcUrl = p.url || SDK_SOURCE_URLS[p.source] || 'https://www.glassearthlive.com';
        const domainLabel = p.domain === 'SEA' ? '⚓ MARITIME' : p.domain === 'AIR' ? '✈ AIR CORRIDOR' : '🛡 NAVAL INTEL';
        const domainColor = p.domain === 'SEA' ? '#4FC3F7' : p.domain === 'AIR' ? '#B3E5FC' : '#81D4FA';
        const linkStyle = 'text-decoration:none;padding:3px 8px;border-radius:4px;font-size:9px;font-weight:700;letter-spacing:0.05em;';
        popup([coords.lng, coords.lat], `<div style="${pStyle}border:1px solid ${domainColor}40;">
          <div style="display:flex;align-items:center;gap:6px;margin-bottom:8px;">
            <div style="width:8px;height:8px;border-radius:50%;background:${domainColor};box-shadow:0 0 8px ${domainColor};"></div>
            <span style="color:${domainColor};font-size:11px;font-weight:700;letter-spacing:0.1em;">${domainLabel}</span>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;font-size:9px;margin-bottom:8px;">
            <div><span style="color:#5C5A54;">FROM</span><br/><span style="color:#E8E6E0;">${htmlEsc(p.fromName || 'Origin')}</span></div>
            <div><span style="color:#5C5A54;">TO</span><br/><span style="color:#E8E6E0;">${htmlEsc(p.toName || 'Destination')}</span></div>
            <div><span style="color:#5C5A54;">DOMAIN</span><br/><span style="color:${domainColor};">${p.domain}</span></div>
            <div><span style="color:#5C5A54;">SOURCE</span><br/><a href="${urlSafe(srcUrl)}" target="_blank" style="color:${domainColor};text-decoration:underline;cursor:pointer;">${htmlEsc(p.source || 'Glass Earth')}</a></div>
          </div>
          <a href="${urlSafe(srcUrl)}" target="_blank" style="${linkStyle}color:${domainColor};border:1px solid ${domainColor}40;background:${domainColor}18;display:inline-block;margin-top:4px;">OPEN SOURCE ↗</a>
        </div>`);
      });
    });

    /* ── Botnet C2 infrastructure (abuse.ch Feodo Tracker) ──
       Every field below is read off the blocklist row. The popup used to lead
       with a randomly chosen attack verb and a fabricated attacker origin;
       what a row actually supports is an address, a family, a hosting
       country and two observation timestamps. */
    map.on('click', 'cyber-heads', e => {
      if (!e.features?.length) return;
      const p = e.features[0].properties as any;
      const coords = (e.features[0].geometry as any).coordinates;
      const online = p.status === 'online';
      const c = online ? '#FF6D00' : '#8A8880';
      const row = (label: string, value: string, color = '#E8E6E0', mono = false) =>
        `<div><span style="color:#5C5A54;font-size:7px;letter-spacing:0.1em;">${label}</span><br/><span style="color:${color};${mono ? 'font-family:monospace;' : ''}">${value}</span></div>`;
      popup(coords, `<div style="${pStyle}border:1px solid ${c}40;">
        <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid ${c}30;padding-bottom:6px;margin-bottom:8px;">
          <div style="color:${c};font-size:12px;font-weight:700;letter-spacing:0.12em;">BOTNET C2 SERVER</div>
          <div style="font-size:8px;padding:2px 6px;border-radius:3px;font-weight:700;letter-spacing:0.1em;background:${c}20;color:${c};border:1px solid ${c}50;">${htmlEsc((p.status || 'unknown').toUpperCase())}</div>
        </div>
        <div style="color:#E8E6E0;font-size:11px;font-weight:bold;margin-bottom:10px;">${htmlEsc(p.malware || 'Family not reported')}</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;font-size:9px;margin-bottom:8px;background:rgba(0,0,0,0.35);padding:8px;border-radius:4px;border:1px solid rgba(255,255,255,0.04);">
          ${row('C2 ADDRESS', htmlEsc(p.ip || '—'), '#00E5FF', true)}
          ${row('PORT', htmlEsc(String(p.port ?? '—')), '#FFD600', true)}
          ${row('HOSTED IN', htmlEsc(p.country || 'Not reported'))}
          ${row('AS', htmlEsc(p.as_number ? `AS${p.as_number}` : '—'), '#E8E6E0', true)}
          ${row('FIRST SEEN', htmlEsc(p.first_seen || 'Not reported'))}
          ${row('LAST ONLINE', htmlEsc(p.last_online || 'Not reported'))}
        </div>
        ${p.hostname ? `<div style="font-size:9px;color:#8A8880;margin-bottom:8px;font-family:monospace;word-break:break-all;">${htmlEsc(p.hostname)}</div>` : ''}
        <div style="font-size:8px;color:#5C5A54;line-height:1.5;margin-bottom:8px;">Blocklist entry, not an observed attack. Marker sits at the hosting country's centroid, not the host's location.</div>
        <div style="font-size:7px;color:#5C5A54;text-align:center;letter-spacing:0.1em;">SOURCE: <a href="${urlSafe(p.source_url || 'https://feodotracker.abuse.ch/browse/')}" target="_blank" style="color:${c};text-decoration:underline;">ABUSE.CH FEODO TRACKER ↗</a></div>
      </div>`);
    });

    // ── Generic hover for clickables ──
    ['cctv-dots','eq-circles','fires-heat','gdelt-dots','weather-dots','infra-dots','maritime-dots','choke-dots','news-dots','balloon-dots','rad-dots','ship-dots','scan-targets-dots','sdk-sea','sdk-sea-glow','sdk-sea-atmo','sdk-air','sdk-air-glow','sdk-air-atmo','sdk-intel','sdk-intel-glow','sdk-intel-atmo','malware-dots','cyber-heads','gdelt-events-dots','cf-outage-dots','cf-attack-dots','alert-pin-dots'].forEach(layer => {
      map.on('mouseenter', layer, () => { map.getCanvas().style.cursor = 'pointer'; });
      map.on('mouseleave', layer, () => { map.getCanvas().style.cursor = ''; });
    });

    // ── Scan Targets click ──
    map.on('click', 'scan-targets-dots', (e: any) => {
      const p = e.features?.[0]?.properties;
      if (!p) return;
      const coords = e.features[0].geometry.coordinates.slice();
      popup(coords, `<div style="${pStyle}border:1px solid rgba(255,61,61,0.5);">
        <div style="color:#FF3D3D;font-size:12px;font-weight:700;margin-bottom:6px;">🎯 TARGET: ${htmlEsc(p.id)}</div>
        <div style="font-size:9px;color:#E8E6E0;margin-bottom:8px;">${htmlEsc(p.city || 'Unknown')}, ${htmlEsc(p.country || 'Unknown')} — ${htmlEsc(p.isp || 'Unknown ISP')}</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;font-size:9px;">
          <div><span style="color:#5C5A54;">TYPE</span><br/><span style="color:#00E5FF;">${(p.type || 'UNKNOWN').toUpperCase()}</span></div>
          <div><span style="color:#5C5A54;">COORDS</span><br/><span style="color:#E8E6E0;">${coords[1].toFixed(3)}°, ${coords[0].toFixed(3)}°</span></div>
        </div>
      </div>`);
    });

    // ── SCM Suppliers ──
    map.on('click', 'scm-dots', e => {
      if (!e.features?.length) return;
      const p = e.features[0].properties as any;
      const coords = (e.features[0].geometry as any).coordinates;
      const color = p.risk_level === 'CRITICAL' ? '#FF1744' : p.risk_level === 'HIGH' ? '#FF9500' : '#00BCD4';
      const activeThreats = p.active_threats ? JSON.parse(p.active_threats) : [];
      
      let threatsHtml = '';
      if (activeThreats.length > 0) {
        threatsHtml = `<div style="margin-top:8px;padding-top:6px;border-top:1px solid ${color}40;color:${color};font-size:9px;font-weight:bold;">
          ACTIVE THREATS:<br/>${activeThreats.map((t: string) => `⚠ ${htmlEsc(t)}`).join('<br/>')}
        </div>`;
      }

      popup(coords, `<div style="${pStyle}border:1px solid ${color}40;">
        <div style="color:${color};font-size:12px;font-weight:700;margin-bottom:4px;">🏢 ${htmlEsc(p.name)}</div>
        <div style="font-size:9px;color:#aaa;margin-bottom:8px;">${htmlEsc(p.category)} | ${htmlEsc(p.city)}, ${htmlEsc(p.country)}</div>
        <div style="display:grid;grid-template-columns:1fr;gap:4px;font-size:11px;">
          <div><span style="color:#5C5A54;font-size:9px;">SCM RISK LEVEL</span><br/><span style="color:${color};font-weight:bold;">${p.risk_level}</span></div>
        </div>
        ${threatsHtml}
      </div>`);
    });

    // ── Balloons / Sondes ──
    map.on('click', 'balloon-dots', e => {
      if (!e.features?.length) return;
      const p = e.features[0].properties as any;
      const coords = (e.features[0].geometry as any).coordinates;
      popup(coords, `<div style="${pStyle}border:1px solid ${p.color}40;">
        <div style="color:${p.color};font-size:12px;font-weight:700;letter-spacing:0.1em;margin-bottom:4px;">🎈 ${p.callsign}</div>
        <div style="font-size:9px;color:#aaa;margin-bottom:8px;">${p.type.toUpperCase()} / STATUS: ${p.status.toUpperCase()}</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;font-size:9px;">
          <div><span style="color:#5C5A54;">ALTITUDE</span><br/><span style="color:#E8E6E0;">${p.altitude} m</span></div>
          <div><span style="color:#5C5A54;">SPEED</span><br/><span style="color:#E8E6E0;">${Math.round(p.speed)} km/h</span></div>
          <div><span style="color:#5C5A54;">VERT RATE</span><br/><span style="color:${p.verticalRate > 0 ? '#00E676' : '#FF3D3D'};">${p.verticalRate.toFixed(1)} m/s</span></div>
          <div><span style="color:#5C5A54;">TEMP</span><br/><span style="color:#E8E6E0;">${p.temperature}°C</span></div>
        </div>
      </div>`);
    });

    // ── Radiation ──
    map.on('click', 'rad-dots', e => {
      if (!e.features?.length) return;
      const p = e.features[0].properties as any;
      const coords = (e.features[0].geometry as any).coordinates;
      const color = p.status === 'DANGER' ? '#FF1744' : p.status === 'WARNING' ? '#FF9500' : '#AB47BC';
      popup(coords, `<div style="${pStyle}border:1px solid ${color}40;">
        <div style="color:${color};font-size:12px;font-weight:700;margin-bottom:4px;">☢️ ${p.name}</div>
        <div style="font-size:9px;color:#aaa;margin-bottom:8px;">${p.city}, ${p.country}</div>
        <div style="display:grid;grid-template-columns:1fr;gap:4px;font-size:11px;">
          <div><span style="color:#5C5A54;font-size:9px;">READING</span><br/><span style="color:${color};font-weight:bold;">${p.reading} nSv/h</span></div>
          <div><span style="color:#5C5A54;font-size:9px;">STATUS</span><br/><span style="color:${color};">${p.status}</span></div>
          <div><span style="color:#5C5A54;font-size:9px;">NETWORK</span><br/><span style="color:#E8E6E0;">${p.network}</span></div>
        </div>
      </div>`);
    });

    // ── Maritime Ships ──
    // Builder stands alone for the same reason as the flight one: a
    // shared-link ship opens this popup without a click.
    const showShipPopup = (p: any, coords: any) => {
      const color = p.type === 'military' ? '#FF1744' : p.type === 'tanker' ? '#FF9500' : '#00E5FF';
      const icon = p.type === 'military' ? '⚔️' : p.type === 'tanker' ? '🛢️' : '🚢';
      /* AIS positions age in silence — a vessel that last reported 9 minutes
         ago must not read as live as one that reported 20 seconds ago. The
         report age and the feed it came from ride under the destination. */
      const ageMs = p.timestamp ? Date.now() - Number(p.timestamp) : NaN;
      const reported = !Number.isFinite(ageMs) || ageMs < 0 ? '—'
        : ageMs < 60_000 ? `${Math.max(1, Math.round(ageMs / 1000))}S AGO`
        : ageMs < 3_600_000 ? `${Math.round(ageMs / 60_000)} MIN AGO`
        : `${(ageMs / 3_600_000).toFixed(1)}H AGO`;
      const sourceLabel = p.source === 'aisstream' ? 'AISSTREAM' : p.source === 'digitraffic' ? 'BALTIC · DIGITRAFFIC' : 'AIS';

      popup(coords, `<div style="${pStyle}border:1px solid ${color}60;box-shadow:inset 0 0 12px ${color}15;">
        <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid ${color}40;padding-bottom:6px;margin-bottom:8px;">
          <div style="color:${color};font-size:12px;font-weight:700;letter-spacing:0.1em;">${icon} [ ${(p.type||'VESSEL').toUpperCase()} ]</div>
          <div style="color:#5C5A54;font-size:9px;">FLAG: ${p.flag||'UNK'}</div>
        </div>
        <div style="color:#E8E6E0;font-size:11px;font-weight:bold;margin-bottom:10px;">${p.name || 'UNIDENTIFIED VESSEL'}</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;font-size:9px;margin-bottom:8px;background:rgba(0,0,0,0.3);padding:6px;border-radius:4px;">
          <div><span style="color:#5C5A54;">SPEED</span><br/><span style="color:${color};font-family:monospace;">${Number(p.speed).toFixed(1)} kn</span></div>
          <div><span style="color:#5C5A54;">HEADING</span><br/><span style="color:${color};font-family:monospace;">${Number(p.heading).toFixed(0)}°</span></div>
          <div><span style="color:#5C5A54;">LATITUDE</span><br/><span style="color:#E8E6E0;font-family:monospace;">${coords[1].toFixed(4)}°</span></div>
          <div><span style="color:#5C5A54;">LONGITUDE</span><br/><span style="color:#E8E6E0;font-family:monospace;">${coords[0].toFixed(4)}°</span></div>
        </div>
        <div><span style="color:#5C5A54;font-size:9px;">DESTINATION: </span><span style="color:#E8E6E0;font-size:9px;">${p.destination || 'UNKNOWN'}</span></div>
        <div style="margin-top:2px;"><span style="color:#5C5A54;font-size:9px;">REPORTED: </span><span style="color:#E8E6E0;font-size:9px;">${reported}</span><span style="color:#5C5A54;font-size:9px;"> · SOURCE: </span><span style="color:#E8E6E0;font-size:9px;">${sourceLabel}</span></div>
        <button onclick="window.osirisShareShip && window.osirisShareShip({ mmsi: '${idSafe(p.mmsi||'')}', name: '${jsStr(p.name || '')}', lat: ${coords[1]}, lng: ${coords[0]} })" style="width:100%;margin-top:8px;padding:6px 12px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.20);color:#B0BEC5;font-family:'JetBrains Mono',monospace;font-size:9px;font-weight:bold;letter-spacing:0.1em;border-radius:4px;cursor:pointer;">SHARE THIS SHIP</button>
        <a href="https://www.marinetraffic.com/en/ais/details/ships/mmsi:${p.mmsi}" target="_blank" style="${linkStyle}flex:1;text-align:center;color:${color};border:1px solid ${color}40;background:${color}15;display:inline-block;width:100%;box-sizing:border-box;margin-top:4px;">[ OPEN SOURCE ↗ ]</a>
      </div>`);
    };
    map.on('click', 'ship-dots', e => {
      if (!e.features?.length) return;
      showShipPopup(e.features[0].properties as any, (e.features[0].geometry as any).coordinates);
    });

    // Shared-link targets (page → lib/share-target): the page re-finds the
    // target in the feed and asks for its popup through this ref, so the
    // popup a link opens is byte-for-byte the popup a click opens.
    focusPopupRef.current = { flight: showFlightPopup, ship: showShipPopup };

    // ── Weather Events (NASA EONET + NOAA/NWS + GDACS) ──
    map.on('click', 'weather-dots', e => {
      if (!e.features?.length) return;
      const p = e.features[0].properties as any;
      const coords = (e.features[0].geometry as any).coordinates;
      const iconEmoji = p.icon === 'cyclone' ? '🌀' : p.icon === 'volcano' ? '🌋' : p.icon === 'flood' ? '🌊' : p.icon === 'drought' ? '🏜️' : p.icon === 'ice' ? '🧊' : p.icon === 'weather' ? '⚠️' : '⚡';
      popup(coords, `<div style="${pStyle}border:1px solid rgba(224,64,251,0.3);">
        <div style="color:#E040FB;font-size:14px;font-weight:700;margin-bottom:6px;">${iconEmoji} ${p.type || 'Weather Event'}</div>
        <div style="font-size:10px;color:#E8E6E0;margin-bottom:8px;line-height:1.4;">${p.title || 'Unknown event'}</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;font-size:9px;margin-bottom:8px;">
          <div><span style="color:#5C5A54;">SEVERITY</span><br/><span style="color:${p.severity === 'high' ? '#FF1744' : '#FFD700'};">${(p.severity||'low').toUpperCase()}</span></div>
          <div><span style="color:#5C5A54;">COORDS</span><br/><span style="color:#E8E6E0;">${coords[1].toFixed(3)}°, ${coords[0].toFixed(3)}°</span></div>
        </div>
        <div style="display:flex;gap:6px;">
          ${p.source ? `<a href="${p.source}" target="_blank" style="${linkStyle}color:#E040FB;border:1px solid rgba(224,64,251,0.4);background:rgba(224,64,251,0.1);">📡 SOURCE</a>` : ''}
        </div>
      </div>`);
    });

    // ── Nuclear Infrastructure ──
    map.on('click', 'infra-dots', e => {
      if (!e.features?.length) return;
      const p = e.features[0].properties as any;
      const coords = (e.features[0].geometry as any).coordinates;
      const status = String(p.status ?? '');

      // Same order and colours as the infra-dots paint expression above, so the
      // popup's accent always matches the dot the user just clicked.
      const accent =
        status.includes('SEISMIC RISK') ? '#E65100' :
        status === 'Active Conflict Zone' ? '#D32F2F' :
        status.includes('Decommission') ? '#546E7A' :
        status === 'Under Construction' ? '#FFA726' :
        '#26A69A';

      // A facility with no reactor (waste storage, enrichment) and a research
      // reactor rated in thermal MW both carry 0 here — neither is an electrical
      // figure, so both render as "—" rather than as a real 0 MWe.
      const row = (label: string, value: string, color = '#E8E6E0') =>
        `<div><span style="color:#5C5A54;">${label}</span><br/><span style="color:${color};">${value}</span></div>`;

      const ref = p.sourceUrl
        ? `<a href="${htmlEsc(p.sourceUrl)}" target="_blank" rel="noopener noreferrer" style="${linkStyle}color:${accent};border:1px solid ${accent}66;background:${accent}1A;">REFERENCE</a>`
        : '';

      popup(coords, `<div style="${pStyle}border:1px solid ${accent}4D;">
        <div style="color:${accent};font-size:14px;font-weight:700;margin-bottom:2px;">☢️ ${htmlEsc(p.name || 'Nuclear Facility')}</div>
        <div style="color:#5C5A54;font-size:9px;letter-spacing:0.1em;margin-bottom:10px;">${htmlEsc([p.city, p.country].filter(Boolean).join(', ')) || '—'}</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px 6px;font-size:9px;">
          ${row('STATUS', htmlEsc(status) || '—', accent)}
          ${row('OWNER', htmlEsc(p.owner) || '—')}
          ${row('REACTORS', p.reactors ? htmlEsc(p.reactors) : '—', accent)}
          ${row('CAPACITY', p.capacityMW ? `${Number(p.capacityMW).toLocaleString()} MWe` : '—')}
        </div>
        <div style="margin-top:10px;padding-top:8px;border-top:1px solid rgba(255,255,255,0.08);font-size:9px;color:#5C5A54;">
          ${coords[1].toFixed(3)}°, ${coords[0].toFixed(3)}°
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          ${ref}
          <a href="https://www.google.com/maps/@${coords[1]},${coords[0]},14z/data=!3m1!1e3" target="_blank" rel="noopener noreferrer" style="${linkStyle}color:#8A8880;border:1px solid rgba(255,255,255,0.15);background:rgba(255,255,255,0.04);">SATELLITE</a>
        </div>
      </div>`);
    });

    // ── Maritime Ports & Naval Bases ──
    map.on('click', 'maritime-dots', e => {
      const p = e.features?.[0]?.properties;
      if (!p) return;
      const coords = (e.features![0].geometry as any).coordinates;
      const typeColor = p.type === 'naval' ? '#FF3D3D' : p.type === 'energy' ? '#FF9500' : '#00BCD4';
      const typeLabel = p.type === 'naval' ? 'NAVAL BASE' : p.type === 'energy' ? 'ENERGY PORT' : 'CONTAINER PORT';
      
      const congestionHtml = p.congestion ? `
        <div style="margin-top:8px;padding-top:6px;border-top:1px solid rgba(255,255,255,0.1);">
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;">
            <div><span style="color:#5C5A54;font-size:9px;">CONGESTION</span><br/><span style="color:${p.congestion === 'SEVERE' ? '#FF1744' : p.congestion === 'CONGESTED' ? '#FF9500' : '#00E676'};font-weight:bold;font-size:10px;">${p.congestion}</span></div>
            <div><span style="color:#5C5A54;font-size:9px;">EST. DWELL TIME</span><br/><span style="color:#E8E6E0;font-weight:bold;font-size:10px;">${p.dwell_time || 'Unknown'}</span></div>
          </div>
        </div>` : '';

      popup(coords, `<div style="${pStyle}border:1px solid ${typeColor}40;">
        <div style="color:${typeColor};font-weight:bold;font-size:11px;margin-bottom:4px;">${p.name}</div>
        <div style="color:#999;font-size:9px;margin-bottom:6px;">${typeLabel} — ${p.country}</div>
        ${p.volume ? `<div style="font-size:9px;color:#aaa;">Volume: <span style="color:${typeColor};font-weight:bold;">${p.volume}</span></div>` : ''}
        ${p.fleet ? `<div style="font-size:9px;color:#aaa;">Fleet: <span style="color:${typeColor};font-weight:bold;">${p.fleet}</span></div>` : ''}
        ${p.rank ? `<div style="font-size:9px;color:#aaa;">Global Rank: <span style="color:${typeColor};font-weight:bold;">#${p.rank}</span></div>` : ''}
        ${congestionHtml}
      </div>`);
    });

    // ── Maritime Chokepoints ──
    map.on('click', 'choke-dots', e => {
      const p = e.features?.[0]?.properties;
      if (!p) return;
      const coords = (e.features![0].geometry as any).coordinates;
      const riskCol = p.risk === 'CRITICAL' ? '#FF1744' : p.risk === 'HIGH' ? '#FF9500' : p.risk === 'ELEVATED' ? '#FFD700' : '#00E676';
      popup(coords, `<div style="${pStyle}border:1px solid ${riskCol}40;">
        <div style="color:#FF9500;font-weight:bold;font-size:11px;margin-bottom:4px;">${p.name}</div>
        <div style="font-size:9px;color:#aaa;">Traffic: <span style="color:#fff;">${p.traffic}</span></div>
        <div style="font-size:9px;color:#aaa;">Risk: <span style="color:${riskCol};font-weight:bold;">${p.risk}</span></div>
      </div>`);
    });

    // ── Live News (opens feed viewer) ──
    map.on('click', 'news-dots', e => {
      const p = e.features?.[0]?.properties;
      if (!p) return;
      onEntityClick?.({
        type: 'live_news',
        name: p.name,
        city: p.city,
        country: p.country,
        url: p.url,
        category: p.category,
        embed_allowed: p.embed_allowed !== false && p.embed_allowed !== 'false',
      });
    });

    // ── Live Alert pins: the report, the place it names, and its footage ──
    const alertPopupHtml = (reports: AlertPinProps[]) => {
      const [p, ...rest] = reports;
      const c = (ALERT_KINDS[p.kind as AlertKind] ?? ALERT_KINDS.news).color;
      const label = (ALERT_KINDS[p.kind as AlertKind] ?? ALERT_KINDS.news).label;
      const link = urlSafe(p.link);
      const video = urlSafe(p.video);
      const thumb = urlSafe(p.thumb);
      /* Footage plays in place where the source serves the file; a video it
         only shows on its own site gets its preview and a way through to it. */
      const media = video !== '#'
        ? `<video src="${video}"${thumb !== '#' ? ` poster="${thumb}"` : ''} controls playsinline preload="none" style="display:block;width:100%;max-height:180px;margin-top:10px;border-radius:6px;background:#000;"></video>`
        : thumb !== '#'
          ? `<a href="${link}" target="_blank" rel="noopener noreferrer" style="display:block;position:relative;margin-top:10px;">
              <img src="${thumb}" referrerpolicy="no-referrer" alt="" style="display:block;width:100%;max-height:180px;object-fit:cover;border-radius:6px;">
              ${p.media_kind === 'video' ? `<span style="position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);background:rgba(0,0,0,0.75);color:#fff;font-size:9px;letter-spacing:0.1em;padding:4px 10px;border-radius:12px;">▶ WATCH${p.duration ? ` · ${htmlEsc(p.duration)}` : ''}</span>` : ''}
            </a>`
          : '';
      const more = rest.slice(0, 4).map(r => {
        const rc = (ALERT_KINDS[r.kind as AlertKind] ?? ALERT_KINDS.news).color;
        return `<a href="${urlSafe(r.link)}" target="_blank" rel="noopener noreferrer" style="display:flex;gap:6px;align-items:baseline;color:#C9C5BC;text-decoration:none;font-size:10px;line-height:1.35;margin-top:5px;">
          <span style="flex:none;width:6px;height:6px;border-radius:50%;background:${rc};transform:translateY(-1px);"></span>
          <span>${htmlEsc(r.title)} <span style="color:#5C5A54;">· ${htmlEsc(r.source_name)} · ${htmlEsc(timeAgo(r.published))}</span></span>
        </a>`;
      }).join('');
      return `
      <div style="${pStyle}border:1px solid ${c}66;width:300px;max-width:100%;padding:14px;max-height:min(44vh,440px);overflow-y:auto;">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;font-size:9.5px;letter-spacing:0.12em;">
          <span style="width:7px;height:7px;border-radius:50%;background:${c};box-shadow:0 0 8px ${c};"></span>
          <span style="color:${c};font-weight:700;">${label}</span>
          <span style="color:#8A8880;margin-left:auto;">${htmlEsc(timeAgo(p.published))}</span>
        </div>
        <div style="color:#F2EFE8;font-family:Inter,system-ui,sans-serif;font-size:12.5px;font-weight:600;line-height:1.35;">${htmlEsc(p.title)}</div>
        <div style="margin-top:6px;font-size:9.5px;color:#8A8880;">${htmlEsc(p.source_name)}${p.lean ? ` · <span style="color:#9B978E;">${htmlEsc(p.lean)}</span>` : ''}</div>
        <div style="margin-top:6px;font-size:9.5px;color:${c};" title="The place the post names, resolved against OpenStreetMap. Town-level: a post names a place, not an exact spot.">📍 ${htmlEsc(p.place_label)}<span style="color:#5C5A54;"> · ${p.precision === 'region' ? 'region' : 'place'} named in the post · © OpenStreetMap</span></div>
        ${media}
        ${link !== '#' ? `<a href="${link}" target="_blank" rel="noopener noreferrer" style="${linkStyle}color:${c};border:1px solid ${c}66;background:${c}1a;">OPEN POST ↗</a>` : ''}
        ${more ? `<div style="margin-top:10px;padding-top:8px;border-top:1px solid rgba(255,255,255,0.06);"><div style="font-size:8.5px;letter-spacing:0.14em;color:#5C5A54;">ALSO HERE</div>${more}</div>` : ''}
      </div>`;
    };

    /* Several reports can name the same town; they stack, newest first. */
    const reportsAt = (coords: [number, number], leadId?: string) => {
      const seen = new Set<string>();
      return alertPinsRef.current
        .filter(f => f.geometry.coordinates[0] === coords[0] && f.geometry.coordinates[1] === coords[1])
        .map(f => f.properties)
        .filter(p => !seen.has(p.id) && seen.add(p.id))
        .sort((a, b) => (a.id === leadId ? -1 : b.id === leadId ? 1 : Date.parse(b.published) - Date.parse(a.published)));
    };

    /** Rings the pin a popup is open on, and clears the ring when it closes. */
    const markSelected = (id: string) => {
      try { map.setFilter('alert-pin-selected', ['==', ['get','id'], id]); } catch { /* style not settled */ }
    };
    const openAlertPopup = (feature: AlertPinFeature, leadId?: string) => {
      popup(feature.geometry.coordinates, alertPopupHtml(reportsAt(feature.geometry.coordinates, leadId)));
      markSelected(feature.properties.id);
      popupRef.current?.once('close', () => markSelected(''));
    };

    map.on('click', 'alert-pin-dots', e => {
      // Matched by id: a rendered feature's geometry is tile-quantised, so it
      // does not equal the coordinates the pin was placed at.
      const ids = new Set((e.features ?? []).map(f => f.properties?.id));
      const lead = alertPinsRef.current.find(f => ids.has(f.properties.id));
      if (lead) openAlertPopup(lead);
    });

    openAlertPinRef.current = (id: string) => {
      const f = alertPinsRef.current.find(x => x.properties.id === id);
      if (f) openAlertPopup(f, id);
    };

    /*
     * Keep the canvas the size of its container.
     *
     * MapLibre reads the container once, when it is constructed, and falls
     * back to 400x300 if the container has no size yet. Its own trackResize
     * watches the window, which never fires when the container is what
     * changed — so a map built a frame too early stayed 400x300 inside a full
     * screen container for the rest of the session, which is what the live
     * site was serving: a small square of map in the corner of a black page.
     * A window resize did not recover it; one resize() call did.
     */
    const sizeToContainer = new ResizeObserver(() => map.resize());
    sizeToContainer.observe(container);

    return () => {
      if (ghostSettleTimer) clearTimeout(ghostSettleTimer);
      sizeToContainer.disconnect();
      cancelAnimationFrame(hoverFrame);
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Day/Night
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const map = mapRef.current;
    const update = () => {
      const src = map.getSource('day-night') as any;
      if (!src) return;
      if (!activeLayers.day_night) { src.setData(EMPTY_FC); return; }
      src.setData({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Polygon', coordinates: [computeSolarTerminator()] }, properties: {} }] });
    };
    update();
    const iv = setInterval(update, 300000); // 5 min (was 1 min — shadow barely moves)
    return () => clearInterval(iv);
  }, [mapReady, activeLayers.day_night]);

  // Helper to set GeoJSON
  const setGeo = useCallback((source: string, features: any[]) => {
    const src = mapRef.current?.getSource(source) as any;
    if (src) src.setData({ type: 'FeatureCollection', features });
  }, []);

  const setVis = useCallback((ids: string[], visible: boolean) => {
    const map = mapRef.current;
    if (!map) return;
    ids.forEach(id => { if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none'); });
  }, []);

  // Flight data → GeoJSON (GPU rendered)
  useEffect(() => {
    if (!mapReady) return;
    const toFeatures = (arr: any[], decimate: number = 1) => {
      let filtered = arr || [];
      if (decimate > 1) {
        filtered = filtered.filter((_, i) => i % decimate === 0);
      }
      return filtered.map((f: any) => ({
        type: 'Feature' as const, geometry: { type: 'Point' as const, coordinates: [f.lng, f.lat] },
        properties: { callsign: f.callsign, heading: f.heading || 0, alt: f.alt, model: f.model, speed_knots: f.speed_knots, registration: f.registration, icao24: f.icao24 },
      }));
    };
    setGeo('flights', activeLayers.flights ? toFeatures(data.commercial_flights, 10) : []);
    setGeo('private-fl', activeLayers.private ? toFeatures(data.private_flights, 2) : []);
    setGeo('jets', activeLayers.jets ? toFeatures(data.private_jets, 2) : []);
    setGeo('military', activeLayers.military ? toFeatures(data.military_flights) : []);
  }, [mapReady, data.commercial_flights, data.private_flights, data.private_jets, data.military_flights, activeLayers.flights, activeLayers.private, activeLayers.jets, activeLayers.military]);

  /* Shared-link target focus (lib/share-target): the page resolved the
     link's flight/ship in this same data and centred on it; open its popup
     here, from the feed record itself, so what opens is exactly what a
     click on the dot would have built. Guarded the way every map touch
     must be (AGENTS.md): style loaded, builders registered, and any
     failure degrades to "centred + watched, no popup" — never a crash. */
  const shareFocusHandledRef = useRef(0);
  useEffect(() => {
    if (!shareFocus || !mapReady || shareFocusHandledRef.current === shareFocus.ts) return;
    const openers = focusPopupRef.current;
    const map = mapRef.current;
    if (!openers || !map) return;
    try {
      if (!map.loaded()) return; // style not settled yet — a later data tick retries
      if (shareFocus.kind === 'flight') {
        const buckets = [data.commercial_flights, data.private_flights, data.private_jets, data.military_flights];
        for (const arr of buckets) {
          const f = (arr || []).find((x: any) => x?.icao24 === shareFocus.id);
          if (f) {
            shareFocusHandledRef.current = shareFocus.ts;
            openers.flight(
              { callsign: f.callsign, heading: f.heading || 0, alt: f.alt, model: f.model, speed_knots: f.speed_knots, registration: f.registration, icao24: f.icao24 },
              [f.lng, f.lat],
            );
            return;
          }
        }
      } else {
        const s = (data.maritime_ships || []).find((x: any) => String(x?.mmsi ?? x?.id ?? '') === shareFocus.id);
        if (s) {
          shareFocusHandledRef.current = shareFocus.ts;
          openers.ship(
            { name: s.name || String(s.mmsi), type: s.type || 'cargo', speed: s.speed, heading: s.heading, destination: s.destination, flag: s.flag, mmsi: s.mmsi, timestamp: s.timestamp, source: s.source },
            [s.lng, s.lat],
          );
        }
      }
    } catch { /* the page already centred + watched the target; the popup is a garnish */ }
  }, [shareFocus, mapReady, data]);

  /**
   * Pull the palette out of the document whenever it can have changed.
   *
   * Two triggers, and they need different timing. The Style Studio writes the
   * properties and then dispatches, so reading straight away is correct. A
   * theme switch flips a class on <body> from an effect in the page component
   * — a parent, so it runs *after* this one — and reading now would return the
   * outgoing theme. The extra frame covers that case.
   */
  useEffect(() => {
    const read = () => {
      const cs = getComputedStyle(document.body);
      const next = readMapPalette(name => cs.getPropertyValue(name));
      setPalette(prev => (MAP_PALETTE_KEYS.every(k => prev[k] === next[k]) ? prev : next));
    };
    read();
    const raf = requestAnimationFrame(read);
    window.addEventListener(STYLE_EVENT, read);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener(STYLE_EVENT, read);
    };
  }, [theme]);

    // Update aircraft icon colors dynamically on theme switch
    useEffect(() => {
      if (!mapReady || !mapRef.current) return;
      const map = mapRef.current;

      const updateMapIcon = (id: string, color: string, size: number) => {
        if (!map.hasImage(id)) return;
        const canvas = document.createElement('canvas');
        canvas.width = size; canvas.height = size;
        const ctx = canvas.getContext('2d')!;
        const cx = size / 2, cy = size / 2;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(cx, cy - size * 0.4);
        ctx.lineTo(cx - size * 0.12, cy + size * 0.1);
        ctx.lineTo(cx - size * 0.4, cy + size * 0.2);
        ctx.lineTo(cx - size * 0.4, cy + size * 0.3);
        ctx.lineTo(cx - size * 0.12, cy + size * 0.15);
        ctx.lineTo(cx, cy + size * 0.35);
        ctx.lineTo(cx + size * 0.12, cy + size * 0.15);
        ctx.lineTo(cx + size * 0.4, cy + size * 0.3);
        ctx.lineTo(cx + size * 0.4, cy + size * 0.2);
        ctx.lineTo(cx + size * 0.12, cy + size * 0.1);
        ctx.closePath();
        ctx.fill();
        map.updateImage(id, { width: size, height: size, data: new Uint8Array(ctx.getImageData(0, 0, size, size).data) });
      };

      updateMapIcon('plane-cyan', palette.flightCivil, 24);
      updateMapIcon('plane-green', palette.flightPrivate, 24);
      updateMapIcon('plane-pink', palette.flightGov, 24);
      updateMapIcon('plane-red', palette.flightMilitary, 24);
      updateMapIcon('plane-grey', palette.flightUnknown, 24);
    }, [mapReady, palette]);

  // OI's arcs take their three tones from the Style Studio (violet, magenta, indigo unless changed).
  useEffect(() => {
    oiGlobeRef.current?.setColors({ support: palette.oiSupport, oppose: palette.oiOppose, neutral: palette.oiNeutral });
  }, [palette.oiSupport, palette.oiOppose, palette.oiNeutral]);

    /* Cameras are circles and a label, so no image to rebuild — the colour is
       a paint property on each. */
    useEffect(() => {
      if (!mapReady || !mapRef.current) return;
      const map = mapRef.current;
      if (map.getLayer('cctv-dots')) map.setPaintProperty('cctv-dots', 'circle-color', palette.cctv);
      if (map.getLayer('cctv-open')) map.setPaintProperty('cctv-open', 'circle-color', palette.cctv);
      const pickedGold = getComputedStyle(document.body).getPropertyValue('--gold-primary').trim();
      if (pickedGold && map.getLayer('cctv-picked-ring')) map.setPaintProperty('cctv-picked-ring', 'circle-stroke-color', pickedGold);
      if (pickedGold && map.getLayer('cctv-picked-slot')) map.setPaintProperty('cctv-picked-slot', 'text-color', pickedGold);
      if (map.getLayer('cctv-label')) {
        if (theme === 'day') {
          /* Re-assert the day label treatment rather than pushing the
             palette colour: that colour is the dot colour, and it is
             what washed out over the light basemap. */
          map.setPaintProperty('cctv-label', 'text-color', CCTV_LABEL_DAY.color);
          map.setPaintProperty('cctv-label', 'text-halo-color', CCTV_LABEL_DAY.halo);
          map.setPaintProperty('cctv-label', 'text-halo-width', CCTV_LABEL_DAY.haloWidth);
          /* Opacity belongs to camera ghosting, not the recolour: at full
             strength this is CCTV_LABEL_DAY.opacity exactly (the lib's day
             'full' label is 1), and while ghosted the labels ghost too. */
          map.setPaintProperty('cctv-label', 'text-opacity', cameraGhostPaint(theme, cameraGhostRef.current).label);
        } else {
          map.setPaintProperty('cctv-label', 'text-color', palette.cctv);
        }
      }
    }, [mapReady, palette.cctv, theme]);

  /* The open camera's dot: point the cctv-open layer's filter at it (or at
     nothing, when the viewer closes). Same try/catch shape as the alert-pin
     selection — a filter set before the style settles is dropped, not fatal. */
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const map = mapRef.current;
    if (!map.getLayer('cctv-open')) return;
    try { map.setFilter('cctv-open', ['==', ['to-string', ['get', 'id']], openCameraId ?? ''] as never); } catch { /* style not settled */ }
  }, [mapReady, openCameraId]);

  // ── DECOUPLED LAYER RENDERERS (Performance Optimized) ──

  useEffect(() => {
    if (!mapReady) return;
    setGeo('earthquakes', activeLayers.earthquakes && data.earthquakes ? data.earthquakes.map((eq: any) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [eq.lng, eq.lat] }, properties: { id: eq.id, magnitude: eq.magnitude, place: eq.place, depth: eq.depth, source: eq.source } })) : []);
  }, [mapReady, data.earthquakes, activeLayers.earthquakes, setGeo]);

  /** Catalogue rows -> the packed form the 3D layer draws. */
  const toSatPoints = useCallback((rows: SatelliteRow[]): SatPoint[] => rows.map((s) => ({
    lng: s.lng,
    lat: s.lat,
    altKm: s.alt,
    color: parseColor(satColorFor(s.category, s.color, palette)),
    // Stations are the ones an operator is usually looking for, so they get
    // to be findable in a field of several hundred identical dots.
    size: s.category === 'science' || /ISS|TIANGONG/i.test(s.name || '') ? 2.2 : 1,
  })), [palette]);

  /**
   * Re-points the selection at the same satellite after a refresh.
   *
   * pick() returns an index into the last setPoints() array, and every poll
   * rebuilds that array — a filtered one changes length as well as order. Left
   * as a bare index the highlight ring quietly slides onto whichever satellite
   * now sits at that slot, taking the readout with it.
   */
  const resyncSatSelection = useCallback((rows: SatelliteRow[]) => {
    const id = satSelectedIdRef.current;
    if (!id) return;
    const i = rows.findIndex(r => r.noradId === id);
    // Filtered out, or gone from the catalogue: there is nothing to point at.
    if (i < 0) { clearSat(); return; }
    satPickedRef.current = i;
    satLayerRef.current?.setSelected(i);
    // The satellite has moved since it was clicked; the readout should say where
    // it is now, not where it was.
    setSelectedSat(prev => (prev ? { ...prev, lat: rows[i].lat, lng: rows[i].lng, alt: rows[i].alt } : prev));
  }, [clearSat]);

  useEffect(() => {
    if (!mapReady) return;
    const sats = data.satellites || [];
    const al = activeLayers as any;
    const at = Date.parse(data.satellites_at ?? '');
    satEpochRef.current = Number.isFinite(at) ? at : null;
    
    // If 'All Satellites' is on, show everything
    if (al.satellites) {
      setGeo('satellites', sats.map((s: any) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [s.lng, s.lat] }, properties: { name: s.name, color: satColorFor(s.category, s.color, palette), mission: s.mission, alt: s.alt, noradId: s.noradId, category: s.category } })));
      satRowsRef.current = sats;
      satLayerRef.current?.setPoints(toSatPoints(sats));
      resyncSatSelection(sats);
      return;
    }
    
    // Otherwise filter by enabled sub-layers
    const enabledCategories: string[] = [];
    if (al.sat_comms) enabledCategories.push('comms');
    if (al.sat_military) enabledCategories.push('military');
    if (al.sat_navigation) enabledCategories.push('navigation');
    if (al.sat_earth) enabledCategories.push('earth_obs');
    if (al.sat_science) enabledCategories.push('science');
    
    if (enabledCategories.length === 0) {
      setGeo('satellites', []);
      satRowsRef.current = [];
      satLayerRef.current?.setPoints([]);
      clearSat();
      return;
    }
    
    const filtered = sats.filter((s: any) => enabledCategories.includes(s.category));
    setGeo('satellites', filtered.map((s: any) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [s.lng, s.lat] }, properties: { name: s.name, color: satColorFor(s.category, s.color, palette), mission: s.mission, alt: s.alt, noradId: s.noradId, category: s.category } })));
    satRowsRef.current = filtered;
    satLayerRef.current?.setPoints(toSatPoints(filtered));
    resyncSatSelection(filtered);
  }, [mapReady, data.satellites, activeLayers.satellites, (activeLayers as any).sat_comms, (activeLayers as any).sat_military, (activeLayers as any).sat_navigation, (activeLayers as any).sat_earth, (activeLayers as any).sat_science, data.satellites_at, setGeo, toSatPoints, resyncSatSelection, clearSat]);

  /* Look Up panel focus: the page turned the satellite layer on and flew
     to the satellite; select it here exactly the way a click on its
     marker does (selectSatelliteAt). Declared after the catalogue effect
     above so satRowsRef already holds this commit's rows when it runs —
     a request whose row has not landed yet stays unconsumed and the next
     data tick retries it. Guarded like every map touch (AGENTS.md):
     style loaded, and any failure degrades to "centred, no readout". */
  const satFocusHandledRef = useRef(0);
  useEffect(() => {
    if (!focusSatellite || !mapReady || satFocusHandledRef.current === focusSatellite.ts) return;
    const map = mapRef.current;
    if (!map) return;
    try {
      if (!map.loaded()) return; // style not settled yet — a later data tick retries
      const idx = satRowsRef.current.findIndex(r => r.noradId === focusSatellite.noradId);
      if (idx < 0) return; // catalogue not landed yet, or the satellite left it
      satFocusHandledRef.current = focusSatellite.ts;
      selectSatelliteAt(idx);
    } catch { /* the page already flew there; the readout is a garnish */ }
  }, [focusSatellite, mapReady, data, selectSatelliteAt]);

  useEffect(() => {
    if (!mapReady) return;
    // url has to travel with the feature: /api/gdelt gives every event its own
    // GDACS report link, and dropping it here is what left the popup with
    // nothing to link to.
    setGeo('gdelt', activeLayers.global_incidents && data.gdelt ? data.gdelt.map((e: any) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [e.lng, e.lat] }, properties: { name: e.name, url: e.url, kind: e.type } })) : []);
  }, [mapReady, data.gdelt, activeLayers.global_incidents, setGeo]);

  /* ── GDELT 2.0 Events ── */
  useEffect(() => {
    if (!mapReady) return;
    const al = activeLayers as any;
    setGeo('gdelt-events', al.gdelt_events && data.gdelt_events ? data.gdelt_events.map((e: any) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [e.lng, e.lat] },
      properties: {
        name: e.name, country: e.country, quad: e.quad, quad_label: e.quad_label,
        tone: e.tone, goldstein: e.goldstein, articles: e.articles, url: e.url, date: e.date,
      },
    })) : []);
  }, [mapReady, data.gdelt_events, (activeLayers as any).gdelt_events, setGeo]);

  /* ── Cloudflare Radar: outages ── */
  useEffect(() => {
    if (!mapReady) return;
    const al = activeLayers as any;
    setGeo('cf-outages', al.cf_outages && data.cf_outages ? data.cf_outages.map((o: any) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [o.lng, o.lat] },
      properties: {
        country: o.country, country_name: o.country_name, scope: o.scope, cause: o.cause,
        event_type: o.event_type, description: o.description, start: o.start, end: o.end,
        ongoing: !!o.ongoing, url: o.url,
      },
    })) : []);
  }, [mapReady, data.cf_outages, (activeLayers as any).cf_outages, setGeo]);

  /* ── Cloudflare Radar: attack origins ── */
  useEffect(() => {
    if (!mapReady) return;
    const al = activeLayers as any;
    setGeo('cf-attacks', al.cf_attacks && data.cf_attack_origins ? data.cf_attack_origins.map((a: any) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [a.lng, a.lat] },
      properties: { country: a.country, country_name: a.country_name, share: a.share },
    })) : []);
  }, [mapReady, data.cf_attack_origins, (activeLayers as any).cf_attacks, setGeo]);

  // Malware Threats
  useEffect(() => {
    if (!mapReady) return;
    setGeo('malware-nodes', activeLayers.malware && data.malware_threats ? data.malware_threats.map((t: any) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [t.lng, t.lat] },
      properties: {
        ip: t.ip, malware: t.malware, status: t.status, threat_type: t.threat_type,
        country: t.country, city: t.city, port: t.port,
        asn: t.asn, as_name: t.as_name,
        // How many live malicious URLs this host serves — the dot is sized by
        // it, so a box distributing forty payloads reads bigger than one.
        url_count: t.url_count ?? 1,
        first_seen: t.first_seen, last_seen: t.last_seen,
        reference: t.reference, reporter: t.reporter,
        detected_at: t.detected_at ?? 0,
      },
    })) : []);
  }, [mapReady, data.malware_threats, activeLayers.malware, setGeo]);

  /* Detections that landed while the operator was watching get a ring for a
     minute. Without it a pushed feed is indistinguishable from a static one —
     nodes simply appear, and the thing that makes it live goes unseen. */
  useEffect(() => {
    if (!mapReady || !mapRef.current || !activeLayers.malware) return;
    const map = mapRef.current;

    /* Arrivals are rare — a handful an hour — so the common case is that there
       is nothing to draw. Tracking whether the last tick drew anything keeps
       this from pushing an empty collection into the source five times a
       second for the entire time the layer is on. */
    let drawing = false;

    const tick = () => {
      const now = Date.now();
      const beacons = arrivalBeacons(data.malware_threats ?? [], now);

      if (beacons.length === 0) {
        if (drawing) { setGeo('malware-new', []); drawing = false; }
        return;
      }

      setGeo('malware-new', beacons.map(b => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [b.lng, b.lat] },
        properties: { age: b.age },
      })));
      drawing = true;

      try {
        // One shared pulse, so the ring reads as a beacon rather than each
        // node breathing on its own schedule.
        map.setPaintProperty('malware-new-ring', 'circle-radius',
          ['interpolate', ['linear'], ['get', 'age'], 0, 6 + Math.sin(now / 200) * 2, 1, 26]);
      } catch { /* style not settled yet */ }
    };

    tick();
    const timer = setInterval(tick, 200);
    return () => { clearInterval(timer); setGeo('malware-new', []); };
  }, [mapReady, data.malware_threats, activeLayers.malware, setGeo]);

  // Network Mesh Generation (Nearest Neighbor Lattice)
  useEffect(() => {
    if (!mapReady) return;
    const meshLinks: any[] = [];
    
    // Generate Malware Botnet Mesh
    if (activeLayers.malware && data.malware_threats && data.malware_threats.length > 1) {
      const nodes = data.malware_threats;
      for (let i = 0; i < nodes.length; i++) {
        // Connect each to next 2 for a global web
        for (let j = 1; j <= 2; j++) {
          const target = nodes[(i + j) % nodes.length];
          meshLinks.push({
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: [[nodes[i].lng, nodes[i].lat], [target.lng, target.lat]] },
            properties: { threat_type: 'malware' }
          });
        }
      }
    }
    setGeo('network-mesh', meshLinks);
  }, [mapReady, activeLayers.malware, data.malware_threats, setGeo]);

  /* ══ BOTNET C2 INFRASTRUCTURE ══
     Static dots, no animation. The arcs that used to fly across this layer
     were drawn between a fabricated attacker origin and the C2's country, and
     the marching-ants animation read as traffic that no source had observed.
     A blocklist has no motion in it. */
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const al = activeLayers as any;
    const indicators = data.cyber_attacks;

    if (!al.cyber_attacks || !indicators?.length) {
      setGeo('cyber-heads', []);
      return;
    }

    // A C2 whose hosting country is unknown has no honest position on a map.
    const dots = indicators
      .filter((c: any) => typeof c.lng === 'number' && typeof c.lat === 'number')
      .map((c: any) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [c.lng, c.lat] },
        properties: {
          id: c.id, ip: c.ip, port: c.port, malware: c.malware, status: c.status,
          hostname: c.hostname, country: c.country, as_number: c.as_number, as_name: c.as_name,
          first_seen: c.first_seen, last_online: c.last_online,
        },
      }));

    setGeo('cyber-heads', dots);
  }, [mapReady, (activeLayers as any).cyber_attacks, data.cyber_attacks, setGeo]);



  useEffect(() => {
    if (!mapReady) return;
    setGeo('cctv', activeLayers.cctv && data.cameras ? data.cameras.map((c: any) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [c.lng, c.lat] }, properties: { id: c.id, name: c.name, city: c.city, country: c.country, source: c.source, feed_url: c.feed_url, stream_url: c.stream_url, stream_type: c.stream_type, stream_code: c.stream_code, external_url: c.external_url } })) : []);
  }, [mapReady, data.cameras, activeLayers.cctv, setGeo]);

  // The cameras on the camera wall, numbered as their tiles are.
  useEffect(() => {
    if (!mapReady) return;
    setGeo('cctv-picked', pickedCameras
      .map((c, i) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [Number(c.lng), Number(c.lat)] }, properties: { id: c.id, slot: i + 1 } }))
      .filter(f => f.geometry.coordinates.every(Number.isFinite)));
  }, [mapReady, pickedCameras, setGeo]);

  useEffect(() => {
    if (!mapReady) return;
    setGeo('fires', activeLayers.fires && data.fires ? data.fires.map((f: any) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [f.lng, f.lat] }, properties: { brightness: f.brightness } })) : []);
  }, [mapReady, data.fires, activeLayers.fires, setGeo]);

  useEffect(() => {
    if (!mapReady) return;
    setGeo('weather', activeLayers.weather && data.weather_events ? data.weather_events.map((w: any) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [w.lng, w.lat] }, properties: { title: w.title, type: w.type, icon: w.icon, severity: w.severity, source: w.source, id: w.id } })) : []);
  }, [mapReady, data.weather_events, activeLayers.weather, setGeo]);

  useEffect(() => {
    if (!mapReady) return;
    setGeo('infrastructure', activeLayers.infrastructure && data.infrastructure ? data.infrastructure.map((i: any) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [i.lng, i.lat] }, properties: { name: i.name, city: i.city, country: i.country, status: i.status, reactors: i.reactors, capacityMW: i.capacityMW, owner: i.owner, sourceUrl: i.sourceUrl ?? null } })) : []);
  }, [mapReady, data.infrastructure, activeLayers.infrastructure, setGeo]);

  useEffect(() => {
    if (!mapReady) return;
    setGeo('maritime', activeLayers.maritime && data.maritime_ports ? data.maritime_ports.map((p: any) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [p.lng, p.lat] }, properties: { name: p.name, country: p.country, type: p.type, volume: p.volume, fleet: p.fleet, rank: p.rank } })) : []);
    setGeo('maritime-choke', activeLayers.maritime && data.maritime_chokepoints ? data.maritime_chokepoints.map((c: any) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [c.lng, c.lat] }, properties: { name: c.name, traffic: c.traffic, risk: c.risk } })) : []);
    setGeo('maritime-ships', activeLayers.maritime && data.maritime_ships ? data.maritime_ships.map((s: any) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [s.lng, s.lat] }, properties: { name: s.name || s.mmsi?.toString(), type: s.type || 'cargo', speed: s.speed, heading: s.heading, destination: s.destination, flag: s.flag, mmsi: s.mmsi, timestamp: s.timestamp, source: s.source } })) : []);
  }, [mapReady, data.maritime_ports, data.maritime_chokepoints, data.maritime_ships, activeLayers.maritime, setGeo]);

  useEffect(() => {
    if (!mapReady) return;
    setGeo('balloons', activeLayers.balloons && data.balloons ? data.balloons.map((b: any) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [b.lng, b.lat] }, properties: { callsign: b.callsign, type: b.type, status: b.status, altitude: b.altitude, speed: b.speed, verticalRate: b.verticalRate, temperature: b.temperature, color: b.color } })) : []);
  }, [mapReady, data.balloons, activeLayers.balloons, setGeo]);

  useEffect(() => {
    if (!mapReady) return;
    setGeo('radiation', activeLayers.radiation && data.radiation ? data.radiation.map((r: any) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [r.lng, r.lat] }, properties: { name: r.name, city: r.city, country: r.country, reading: r.reading, status: r.status, network: r.network } })) : []);
  }, [mapReady, data.radiation, activeLayers.radiation, setGeo]);

  // ══ OSIRIS SDK — Lattice Sensor Mesh ══
  // Uses real submarine cable data for SEA domain, curated routes for AIR/INTEL
  useEffect(() => {
    if (!mapReady) return;
    setGeo('sdk-entities', []);

    const anySDK = activeLayers.sdk_sea || activeLayers.sdk_air || activeLayers.sdk_naval;
    if (!anySDK) {
      setGeo('sdk-links', []);
      return;
    }

    const links: any[] = [];

    // ── SEA DOMAIN: Real submarine cable data (1-for-1 Match) ──
    if (activeLayers.sdk_sea && data.submarine_cables) {
      const ignoredColors = new Set(['#9BB5CC', '#A0B8CD', '#8EABC2', '#9bb5cc', '#a0b8cd', '#8eabc2']);
      for (const cable of data.submarine_cables) {
        if (!cable.geometry) continue;
        
        // Remove the light blue background arcs
        if (cable.properties?.color && ignoredColors.has(cable.properties.color)) continue;
        
        links.push({
          type: 'Feature',
          geometry: cable.geometry, // Raw topographic paths exactly from Submarine Map
          properties: {
            domain: 'SEA',
            fromName: cable.properties?.name || 'Submarine Cable',
            toName: cable.properties?.landing_points || '',
            source: 'Global Subsea Cable Network',
            url: 'https://www.submarinecablemap.com/',
            ...cable.properties,
            color: '#1976D2', // Darker blue as requested, more transparent in layer paint
          },
        });
      }
    }

    setGeo('sdk-links', links);
  }, [mapReady, activeLayers.sdk_sea, activeLayers.sdk_air, activeLayers.sdk_naval, data.submarine_cables, setGeo]);

  useEffect(() => {
    if (!mapReady) return;
    setGeo('live-news', activeLayers.live_news && data.live_feeds ? data.live_feeds.map((f: any) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [f.lng, f.lat] }, properties: { name: f.name, city: f.city, country: f.country, url: f.url, category: f.category, embed_allowed: f.embed_allowed !== false } })) : []);
  }, [mapReady, data.live_feeds, activeLayers.live_news, setGeo]);

  // Live Alert pins. Kept whole in the ref even when the layer is off, so the
  // feed's locate button can still open a report's pin.
  useEffect(() => {
    if (!mapReady) return;
    const reports: PinnedReport[] = Array.isArray(data.alert_pins) ? data.alert_pins : [];
    /* The feed hides what its filters exclude; the map follows it, so a search
       or a theatre filter narrows the pins to the reports being read. */
    const shown = alertPinIds ? new Set(alertPinIds) : null;
    const now = Date.now();

    const placed = reports.flatMap((n): { n: PinnedReport; lat: number; lng: number }[] => {
      if (!n?.place || !Array.isArray(n.coords)) return [];
      const [lat, lng] = n.coords;
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return [];
      if (shown && !shown.has(n.id)) return [];
      return [{ n, lat, lng }];
    });

    // How many reports name each place, so a town can say it carries several.
    const perPlace = new Map<string, number>();
    for (const { lat, lng } of placed) {
      const key = `${lat},${lng}`;
      perPlace.set(key, (perPlace.get(key) ?? 0) + 1);
    }

    alertPinsRef.current = placed.map(({ n, lat, lng }): AlertPinFeature => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [lng, lat] },
      properties: {
        id: n.id,
        kind: n.alert_kind === 'rocket' || n.alert_kind === 'event' ? n.alert_kind : 'news',
        stack: perPlace.get(`${lat},${lng}`) ?? 1,
        fresh: now - Date.parse(n.published) < ALERT_FRESH_MS,
        title: n.title,
        source_name: n.source_name,
        lean: n.lean ?? '',
        published: n.published,
        link: n.link ?? '',
        place_name: n.place!.name,
        place_label: n.place!.label,
        precision: n.place!.precision,
        media_kind: n.media?.kind ?? '',
        video: n.media?.video ?? '',
        thumb: n.media?.thumb ?? '',
        duration: n.media?.duration ?? '',
      },
    }));
    setGeo('alert-pins', activeLayers.alert_pins ? alertPinsRef.current : []);
  }, [mapReady, data.alert_pins, activeLayers.alert_pins, alertPinIds, setGeo]);

  /* The newest reports pulse, so something that just landed catches the eye
     without the other pins moving. Same 200ms tick the malware ring uses. */
  useEffect(() => {
    if (!mapReady || !mapRef.current || !activeLayers.alert_pins) return;
    const map = mapRef.current;
    const tick = () => {
      try {
        map.setPaintProperty('alert-pin-pulse', 'circle-radius', 9 + Math.sin(Date.now() / 260) * 3.5);
        map.setPaintProperty('alert-pin-pulse', 'circle-stroke-opacity', 0.55 + Math.sin(Date.now() / 260) * 0.25);
      } catch { /* style not settled yet */ }
    };
    tick();
    const timer = setInterval(tick, 200);
    return () => clearInterval(timer);
  }, [mapReady, activeLayers.alert_pins]);


  // Visibility
  useEffect(() => {
    if (!mapReady) return;
    setVis(['eq-circles','eq-label'], activeLayers.earthquakes);
    const anySat = activeLayers.satellites || (activeLayers as any).sat_comms || (activeLayers as any).sat_military || (activeLayers as any).sat_navigation || (activeLayers as any).sat_earth || (activeLayers as any).sat_science;
    // The circle layers stay hidden whatever the toggles say — the 3D layer
    // is the single representation, and showing both drew every satellite
    // twice, once flat on the ground and once at altitude.
    setVis(['sat-glow','sat-dots'], false);
    // Clearing the 3D layer is what actually turns satellites off.
    if (!anySat) { satRowsRef.current = []; satLayerRef.current?.setPoints([]); }
    setVis(['gdelt-dots'], activeLayers.global_incidents);
    setVis(['gdelt-events-dots'], (activeLayers as any).gdelt_events);
    setVis(['cf-outage-halo','cf-outage-dots','cf-outage-label'], (activeLayers as any).cf_outages);
    setVis(['cf-attack-dots','cf-attack-label'], (activeLayers as any).cf_attacks);

    setVis(['malware-glow','malware-dots','malware-label','malware-new-ring'], activeLayers.malware);
    setVis(['network-mesh-atmo', 'network-mesh-glow', 'network-mesh-core'], activeLayers.internet_outages || activeLayers.malware);
    setVis(['cyber-heads','cyber-labels'], (activeLayers as any).cyber_attacks);
    setVis(['day-night-fill'], activeLayers.day_night);
    setVis(['us-states-casing','us-states-line'], activeLayers.state_borders !== false);
    setVis(['fl-commercial'], activeLayers.flights);
    setVis(['fl-private'], activeLayers.private);
    setVis(['fl-jets'], activeLayers.jets);
    setVis(['fl-military'], activeLayers.military);
    setVis(['cctv-glow','cctv-dots','cctv-open','cctv-label','cctv-picked-ring','cctv-picked-slot'], activeLayers.cctv);
    setVis(['fires-heat'], activeLayers.fires);
    setVis(['weather-glow','weather-dots','weather-label'], activeLayers.weather);
    setVis(['infra-glow','infra-dots','infra-label'], activeLayers.infrastructure);
    setVis(['maritime-glow','maritime-dots','maritime-label'], activeLayers.maritime);
    setVis(['choke-glow','choke-dots','choke-label'], activeLayers.maritime);
    setVis(['ship-dots','ship-label'], activeLayers.maritime);
    setVis(['news-glow','news-dots','news-label'], activeLayers.live_news);
    setVis(['alert-pin-glow','alert-pin-dots','alert-pin-label','alert-pin-pulse','alert-pin-selected'], activeLayers.alert_pins);
    setVis(['balloon-dots','balloon-label'], activeLayers.balloons);
    setVis(['rad-glow','rad-dots','rad-label'], activeLayers.radiation);
    setVis(['sdk-sea','sdk-sea-glow','sdk-sea-atmo'], activeLayers.sdk_sea !== false);
    setVis(['sdk-air','sdk-air-glow','sdk-air-atmo'], activeLayers.sdk_air !== false);
    setVis(['sdk-intel','sdk-intel-glow','sdk-intel-atmo'], activeLayers.sdk_naval !== false);
  }, [mapReady, activeLayers, setVis]);

  // Scan Targets visualization
  useEffect(() => {
    if (!mapReady || !mapRef.current || !scanTargets) return;
    const map = mapRef.current;
    
    const features = scanTargets.map(t => ({
      type: 'Feature' as const,
      geometry: { type: 'Point' as const, coordinates: [t.lng, t.lat] },
      properties: { ...t }
    }));
    
    const src = map.getSource('scan-targets') as maplibregl.GeoJSONSource;
    if (src) src.setData({ type: 'FeatureCollection', features });
  }, [scanTargets, mapReady]);

  // Projection changes are independent of terrain. Toggling elevation must not
  // zoom, tilt, or reposition the camera the user has already chosen.
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const map = mapRef.current;
    try {
      const projectionChanged = applyMapProjection(map, projection, terrainEnabled);
      const configureSky = projectionChanged || !containerRef.current?.dataset.mapProjection;
      if (containerRef.current) containerRef.current.dataset.mapProjection = projection;
      if (projection === 'globe') {
        // The overview globe's resting tilt, which used to be the initial
        // pitch. Only on a real projection change, so toggling terrain never
        // re-tilts a camera the user has already placed.
        if (configureSky && map.getPitch() < 0.5) map.easeTo({ pitch: 20, duration: 1200 });
        try {
          if (configureSky) map.setSky({
            'sky-color': '#04040A',
            'sky-horizon-blend': 0.5,
            'horizon-color': '#0a0a1a',
            'horizon-fog-blend': 0.3,
            'fog-color': '#04040A',
            'fog-ground-blend': 0.9,
          });
        } catch (e) { console.warn('[OSIRIS] Suppressed error:', e instanceof Error ? e.message : e); }
      } else {
        if (map.getPitch() > 0.5) map.easeTo({ pitch: 0, duration: 350 });
      }
    } catch (e) {
      console.warn('Projection switch failed:', e);
    }
  }, [mapReady, projection, terrainEnabled]);

  // Terrain loads only at regional zooms; globe overview stays inexpensive.
  useEffect(() => {
    if (!mapReady || !mapRef.current || !terrainEnabled) return;
    const map = mapRef.current;
    installTerrainTileProtocol(maplibregl.addProtocol);
    const dispose = attachTerrain(map, status => onTerrainStatusChange?.(status));
    return () => {
      // The map constructor effect removes the entire map first on unmount.
      if (mapRef.current === map) dispose();
    };
  }, [mapReady, terrainEnabled, terrainRetry, onTerrainStatusChange]);

  // A user-requested close-up keeps the current location and avoids a fly-out arc.
  useEffect(() => {
    if (!mapReady || !mapRef.current || !terrainFocus || !terrainEnabled || lastTerrainFocus.current === terrainFocus) return;
    lastTerrainFocus.current = terrainFocus;
    const map = mapRef.current;
    map.easeTo({ zoom: Math.max(10.5, map.getZoom()), pitch: 45, duration: 650 });
  }, [mapReady, terrainFocus, terrainEnabled]);

  // Fly-to
  useEffect(() => {
    if (!mapReady || !mapRef.current || !flyToLocation) return;
    const map = mapRef.current;
    map.flyTo({
      center: [flyToLocation.lng, flyToLocation.lat],
      zoom: flyToLocation.zoom ?? 8,
      duration: flyToLocation.duration ?? 2000,
      ...(flyToLocation.bearing !== undefined ? { bearing: flyToLocation.bearing } : {}),
      ...(flyToLocation.pitch !== undefined ? { pitch: flyToLocation.pitch } : {}),
    });
    const alertId = flyToLocation.alertId;
    if (!alertId) return;
    const open = () => openAlertPinRef.current?.(alertId);
    map.once('moveend', open);
    return () => { map.off('moveend', open); };
  }, [mapReady, flyToLocation]);

  // 3D buildings are independent of the elevation renderer.
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const map = mapRef.current;
    const enabled = activeLayers.terrain_3d;

    try {
      if (enabled) {
        // CARTO's already-loaded vector tiles include the building footprints
        // and render heights. No second worldwide vector source is needed.

        // ── 3D BUILDING EXTRUSION LAYER ──
        if (!map.getLayer('osiris-3d-buildings')) {
          map.addLayer({
            id: 'osiris-3d-buildings',
            source: 'carto',
            'source-layer': 'building',
            type: 'fill-extrusion',
            minzoom: 14.5,
            paint: {
              'fill-extrusion-color': [
                'interpolate', ['linear'], ['get', 'render_height'],
                0, '#1a1a2e',
                20, '#16213e',
                50, '#0f3460',
                120, '#533483',
                300, '#e94560',
              ],
              'fill-extrusion-height': [
                'interpolate', ['linear'], ['zoom'],
                14.5, 0,
                15.5, ['get', 'render_height']
              ],
              'fill-extrusion-base': [
                'interpolate', ['linear'], ['zoom'],
                14.5, 0,
                15.5, ['get', 'render_min_height']
              ],
              'fill-extrusion-opacity': [
                'interpolate', ['linear'], ['zoom'],
                14.5, 0,
                15, 0.7,
              ],
            },
          });
        }

        // Pitch the camera to reveal the 3D skyline
        if (map.getPitch() < 40) {
          map.easeTo({ pitch: 50, duration: 1200 });
        }

      } else {
        // ── DISABLE 3D ──
        if (map.getLayer('osiris-3d-buildings')) map.removeLayer('osiris-3d-buildings');
      }
    } catch (e) {
      console.warn('[OSIRIS] 3D terrain toggle error:', e);
    }
  }, [mapReady, activeLayers.terrain_3d]);

  // Satellite / Dark style switching
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const map = mapRef.current;

    try {
      if (mapStyle !== 'dark') {
        // Add satellite raster tiles
        if (!map.getSource('satellite-tiles')) {
          map.addSource('satellite-tiles', {
            type: 'raster',
            tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
            tileSize: 256,
            maxzoom: 18,
          });
        }
        if (!map.getLayer('satellite-layer')) {
          map.addLayer({ id: 'satellite-layer', type: 'raster', source: 'satellite-tiles', paint: { 'raster-opacity': 0.85 } }, 'day-night-fill');
        } else {
          map.setLayoutProperty('satellite-layer', 'visibility', 'visible');
        }
        /* Hybrid satellite (Rick, 2026-10-27): the imagery alone names
           nothing, so Esri's reference services — built to sit over
           World_Imagery — draw the borders, city and place names and
           roads over it, in the same slot (below every app layer, so
           markers and popups stay on top) and in insertion order, names
           topmost. Each overlay is guarded on its own: a reference
           failure degrades the satellite view to bare imagery, never
           to a broken map. The ride derives this same style, so rides
           get the labelled imagery too. */
        for (const spec of SATELLITE_REFERENCE_LAYERS) {
          try {
            if (!map.getSource(spec.sourceId)) {
              map.addSource(spec.sourceId, {
                type: 'raster',
                tiles: [...spec.tiles],
                tileSize: SATELLITE_REFERENCE_TILE_SIZE,
                maxzoom: SATELLITE_REFERENCE_MAX_ZOOM,
                attribution: spec.attribution,
              });
            }
            if (!map.getLayer(spec.layerId)) {
              map.addLayer({ id: spec.layerId, type: 'raster', source: spec.sourceId }, SATELLITE_REFERENCE_ANCHOR);
            } else {
              map.setLayoutProperty(spec.layerId, 'visibility', 'visible');
            }
          } catch (e) {
            console.warn('Satellite reference layer failed:', e);
          }
        }
      } else {
        if (map.getLayer('satellite-layer')) {
          map.setLayoutProperty('satellite-layer', 'visibility', 'none');
        }
        for (const spec of SATELLITE_REFERENCE_LAYERS) {
          if (map.getLayer(spec.layerId)) {
            map.setLayoutProperty(spec.layerId, 'visibility', 'none');
          }
        }
      }
    } catch (e) {
      console.warn('Style switch failed:', e);
    }

    /* Ride probe: a cockpit ride defaults to this imagery, so while one
       is on, verify the tiles are actually reachable — an Image load of
       one tile at the ride's zoom, retried once — and tell the page if
       they are not, so the ride falls back to the visitor's previous
       style instead of flying over a broken basemap. Map errors naming
       the imagery host fail it faster. Once per ride target. */
    const rideTarget = cockpitTargetRef.current;
    if (mapStyle === 'dark' || !rideTarget) return;
    if (probedSatelliteRideRef.current === rideTarget.icao24) return;
    probedSatelliteRideRef.current = rideTarget.icao24;
    let probeSettled = false;
    let hostErrors = 0;
    const failProbe = () => { if (!probeSettled) { probeSettled = true; cockpitSatFailedRef.current?.(); } };
    const onProbeMapError = (e: { error?: { message?: string } }) => {
      if (probeSettled) return;
      if ((e.error?.message || '').includes('arcgisonline')) { hostErrors += 1; if (hostErrors >= 3) failProbe(); }
    };
    map.on('error', onProbeMapError);
    const probeCenter = map.getCenter();
    const probeUrl = satelliteTileUrl(probeCenter.lat, probeCenter.lng, 11);
    const attemptProbe = (triesLeft: number) => {
      if (probeSettled) return;
      const img = new Image();
      const timer = setTimeout(() => { img.src = ''; if (triesLeft > 0) attemptProbe(triesLeft - 1); else failProbe(); }, 9000);
      img.onload = () => { clearTimeout(timer); probeSettled = true; };
      img.onerror = () => { clearTimeout(timer); if (triesLeft > 0) attemptProbe(triesLeft - 1); else failProbe(); };
      img.src = probeUrl;
    };
    attemptProbe(1);
    return () => { probeSettled = true; map.off('error', onProbeMapError); };
  }, [mapReady, mapStyle]);

  // Live Clouds — NOAA's satellite mosaic, hung at cloud altitude over the
  // ground; see lib/live-clouds-layer. Under the night shade and every marker.
  // On the map they also sit under the place names, as on any weather map, so
  // a storm never hides a city's name; on SAT they go above the imagery, which
  // covers those names anyway. Nothing is fetched until the layer is first
  // switched on, and switching it off frees what it held on the GPU.
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const map = mapRef.current;
    if (!activeLayers.live_clouds) {
      if (map.getLayer(CLOUDS_LAYER)) map.removeLayer(CLOUDS_LAYER);
      if (map.getLayer(CLOUDS_CREDIT)) map.removeLayer(CLOUDS_CREDIT);
      cloudLayerRef.current = null;
      return;
    }
    if (!cloudLayerRef.current || !map.getLayer(CLOUDS_LAYER)) {
      cloudLayerRef.current = createCloudLayer(CLOUDS_LAYER);
      map.addLayer(cloudLayerRef.current, 'day-night-fill');
    }
    const clouds = cloudLayerRef.current;
    clouds.setFrame(frameTime());
    // MapLibre credits the sources its visible layers draw from. The clouds
    // come from no source of its own, so an empty one carries NOAA's credit.
    if (!map.getSource(CLOUDS_CREDIT)) map.addSource(CLOUDS_CREDIT, { type: 'geojson', data: EMPTY_FC, attribution: CLOUDS_ATTRIBUTION });
    if (!map.getLayer(CLOUDS_CREDIT)) map.addLayer({ id: CLOUDS_CREDIT, type: 'circle', source: CLOUDS_CREDIT });
    const satellite = map.getLayer('satellite-layer') && map.getLayoutProperty('satellite-layer', 'visibility') !== 'none';
    const firstLabel = map.getStyle().layers.find(layer => layer.type === 'symbol')?.id;
    map.moveLayer(CLOUDS_LAYER, satellite || !firstLabel ? 'day-night-fill' : firstLabel);
    // A new frame lands every hour; move to it once it is up.
    const refresh = setInterval(() => clouds.setFrame(frameTime()), 5 * 60_000);
    return () => clearInterval(refresh);
  }, [mapReady, activeLayers.live_clouds, mapStyle]);

  // Rain — RainViewer's radar mosaic, keyless, its last two hours as a loop.
  // RainBar (rendered below) adds the frames and holds their time slider.

  // Wind — NOAA GFS surface wind as moving trails, through time. WindBar draws
  // it and holds the time slider; this only credits the source while it's on.
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const map = mapRef.current;
    if (!activeLayers.wind) {
      if (map.getLayer('wind-credit')) map.removeLayer('wind-credit');
      if (map.getSource('wind-credit')) map.removeSource('wind-credit');
      return;
    }
    if (!map.getSource('wind-credit')) map.addSource('wind-credit', { type: 'geojson', data: EMPTY_FC, attribution: WIND_ATTRIBUTION });
    if (!map.getLayer('wind-credit')) map.addLayer({ id: 'wind-credit', type: 'circle', source: 'wind-credit' });
  }, [mapReady, activeLayers.wind, mapStyle]);

  // OSIRIS OI — a prediction drawn as it happens: actors, the events of the
  // simulated worlds and arcs through the sky (see lib/oi/globe). The page feeds it
  // run state directly, so the map does not re-render on every event; the
  // layer re-adds itself after a style change.
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const globe = attachOi(mapRef.current, {
      onSelect: key => onOiSelectRef.current?.(key),
      onHover: hover => onOiHoverRef.current?.(hover),
      onFollowChange: following => onOiFollowRef.current?.(following),
    });
    globe.setColors({ support: paletteRef.current.oiSupport, oppose: paletteRef.current.oiOppose, neutral: paletteRef.current.oiNeutral });
    oiGlobeRef.current = globe;
    onOiGlobeRef.current?.(globe);
    return () => {
      oiGlobeRef.current = null;
      onOiGlobeRef.current?.(null);
      globe.destroy();
    };
  }, [mapReady]);

  // OI Assist's marks: attached once the map is up, fed whatever the assistant marks.
  const highlighterRef = useRef<Highlighter | null>(null);
  const oiHighlightRef = useRef(oiHighlight);
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const h = attachHighlights(mapRef.current);
    h.set(oiHighlightRef.current);
    highlighterRef.current = h;
    return () => { highlighterRef.current = null; h.destroy(); };
  }, [mapReady]);
  useEffect(() => {
    oiHighlightRef.current = oiHighlight;
    highlighterRef.current?.set(oiHighlight);
  }, [oiHighlight]);

  // ── DRAWN POLYGONS ──
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const map = mapRef.current;
    const currentPolygons = drawnPolygons || [];
    const currentIds = currentPolygons.map(p => p.id);
    
    prevDrawnPolygonsRef.current.forEach(id => {
      if (!currentIds.includes(id)) {
        if (map.getLayer(`drawn-polygon-label-${id}`)) map.removeLayer(`drawn-polygon-label-${id}`);
        if (map.getLayer(`drawn-polygon-line-${id}`)) map.removeLayer(`drawn-polygon-line-${id}`);
        if (map.getLayer(`drawn-polygon-fill-${id}`)) map.removeLayer(`drawn-polygon-fill-${id}`);
        if (map.getSource(`drawn-polygon-${id}-label`)) map.removeSource(`drawn-polygon-${id}-label`);
        if (map.getSource(`drawn-polygon-${id}`)) map.removeSource(`drawn-polygon-${id}`);
      }
    });
    prevDrawnPolygonsRef.current = currentIds;

    currentPolygons.forEach(poly => {
      const sourceId = `drawn-polygon-${poly.id}`;
      const fillLayerId = `drawn-polygon-fill-${poly.id}`;
      const lineLayerId = `drawn-polygon-line-${poly.id}`;
      const labelLayerId = `drawn-polygon-label-${poly.id}`;

      // Build a centroid point feature for the label. A Polygon nests its ring
      // one level deeper than a LineString, so the label of a path would sit at
      // 0,0 if both were read the same way.
      const geom: any = poly.geojson.geometry;
      const ring: number[][] = geom?.type === 'LineString' ? (geom.coordinates || []) : (geom?.coordinates?.[0] || []);
      const centroid = ring.length > 0 ? [
        ring.reduce((s: number, c: number[]) => s + c[0], 0) / ring.length,
        ring.reduce((s: number, c: number[]) => s + c[1], 0) / ring.length,
      ] : [0, 0];
      const labelFC = { type: 'FeatureCollection' as const, features: [{ type: 'Feature' as const, properties: { name: poly.name }, geometry: { type: 'Point' as const, coordinates: centroid } }] };

      if (!map.getSource(sourceId)) {
        map.addSource(sourceId, { type: 'geojson', data: poly.geojson });
      } else {
        (map.getSource(sourceId) as maplibregl.GeoJSONSource).setData(poly.geojson);
      }
      if (!map.getSource(`${sourceId}-label`)) {
        map.addSource(`${sourceId}-label`, { type: 'geojson', data: labelFC as any });
      } else {
        (map.getSource(`${sourceId}-label`) as maplibregl.GeoJSONSource).setData(labelFC as any);
      }

      if (!map.getLayer(fillLayerId)) {
        map.addLayer({ id: fillLayerId, type: 'fill', source: sourceId, filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': poly.color, 'fill-opacity': 0.12 } });
      }
      if (!map.getLayer(lineLayerId)) {
        map.addLayer({ id: lineLayerId, type: 'line', source: sourceId, paint: { 'line-color': poly.color, 'line-width': 2.5, 'line-dasharray': [6, 3] } });
      }
      if (!map.getLayer(labelLayerId)) {
        map.addLayer({ id: labelLayerId, type: 'symbol', source: `${sourceId}-label`, layout: { 'text-field': ['get', 'name'], 'text-size': 11, 'text-allow-overlap': true, 'text-ignore-placement': true }, paint: { 'text-color': poly.color, 'text-halo-color': '#000000', 'text-halo-width': 2 } });
      }
    });
  }, [mapReady, drawnPolygons]);

  // ── DIRECTIONS ROUTE ──
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const map = mapRef.current;

    const SRC = 'directions-route';
    const SRC_ALT = 'directions-alternates';
    const SRC_ACTIVE = 'directions-active-step';
    const SRC_ENDS = 'directions-endpoints';
    const IDS = [
      'directions-alt-line', 'directions-line-casing', 'directions-line',
      'directions-active-line', 'directions-endpoint-halo', 'directions-endpoint',
    ];

    const teardown = () => {
      IDS.forEach(id => { if (map.getLayer(id)) map.removeLayer(id); });
      [SRC, SRC_ALT, SRC_ACTIVE, SRC_ENDS].forEach(id => { if (map.getSource(id)) map.removeSource(id); });
    };

    if (!route?.geometry?.coordinates?.length) { teardown(); return; }

    const fc = (features: GeoJSON.Feature[]) => ({ type: 'FeatureCollection' as const, features });
    const line = (coords: [number, number][]): GeoJSON.Feature => ({
      type: 'Feature', properties: {},
      geometry: { type: 'LineString', coordinates: coords },
    });
    const setData = (id: string, data: unknown) => {
      if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data: data as never });
      else (map.getSource(id) as maplibregl.GeoJSONSource).setData(data as never);
    };

    setData(SRC, fc([line(route.geometry.coordinates)]));
    setData(SRC_ALT, fc((route.alternates || []).map(a => line(a.coordinates))));
    setData(SRC_ACTIVE, fc(route.activeSegment?.length ? [line(route.activeSegment)] : []));
    setData(SRC_ENDS, fc([
      { type: 'Feature', properties: { kind: 'origin' }, geometry: { type: 'Point', coordinates: [route.from.lng, route.from.lat] } },
      { type: 'Feature', properties: { kind: 'destination' }, geometry: { type: 'Point', coordinates: [route.to.lng, route.to.lat] } },
    ]));

    // Alternatives sit underneath, muted, so the chosen line stays unambiguous.
    if (!map.getLayer('directions-alt-line')) {
      map.addLayer({
        id: 'directions-alt-line', type: 'line', source: SRC_ALT,
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#5C6470',
          'line-width': ['interpolate', ['linear'], ['zoom'], 5, 2.5, 14, 5],
          'line-opacity': 0.55,
        },
      });
    }
    if (!map.getLayer('directions-line-casing')) {
      map.addLayer({
        id: 'directions-line-casing', type: 'line', source: SRC,
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#001014', 'line-width': ['interpolate', ['linear'], ['zoom'], 5, 5, 14, 11], 'line-opacity': 0.9 },
      });
    }
    if (!map.getLayer('directions-line')) {
      map.addLayer({
        id: 'directions-line', type: 'line', source: SRC,
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#00E5FF',
          'line-width': ['interpolate', ['linear'], ['zoom'], 5, 2.5, 14, 6],
          'line-opacity': 0.95,
        },
      });
    }
    if (!map.getLayer('directions-active-line')) {
      map.addLayer({
        id: 'directions-active-line', type: 'line', source: SRC_ACTIVE,
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#D4AF37',
          'line-width': ['interpolate', ['linear'], ['zoom'], 5, 4, 14, 9],
          'line-opacity': 0.95,
        },
      });
    }
    if (!map.getLayer('directions-endpoint-halo')) {
      map.addLayer({
        id: 'directions-endpoint-halo', type: 'circle', source: SRC_ENDS,
        paint: {
          'circle-radius': 9,
          'circle-color': ['match', ['get', 'kind'], 'origin', '#00FF88', '#FF3B30'],
          'circle-opacity': 0.18,
        },
      });
    }
    if (!map.getLayer('directions-endpoint')) {
      map.addLayer({
        id: 'directions-endpoint', type: 'circle', source: SRC_ENDS,
        paint: {
          'circle-radius': 5,
          'circle-color': ['match', ['get', 'kind'], 'origin', '#00FF88', '#FF3B30'],
          'circle-stroke-width': 1.5,
          'circle-stroke-color': '#001014',
        },
      });
    }
  }, [mapReady, route]);

  // ── ROUTE FRAMING ──
  // Kept apart from drawing so picking a step or an alternative redraws without
  // yanking the camera back out to the whole route.
  const routeFrameKey = route
    ? `${route.from.lat},${route.from.lng},${route.to.lat},${route.to.lng},${route.geometry.coordinates.length}`
    : null;
  useEffect(() => {
    if (!mapReady || !mapRef.current || !route?.geometry?.coordinates?.length) return;
    const coords = route.geometry.coordinates;
    let [west, south, east, north] = [coords[0][0], coords[0][1], coords[0][0], coords[0][1]];
    for (const [lng, lat] of coords) {
      if (lng < west) west = lng;
      if (lng > east) east = lng;
      if (lat < south) south = lat;
      if (lat > north) north = lat;
    }
    mapRef.current.fitBounds([[west, south], [east, north]], { padding: 90, duration: 900, maxZoom: 15 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapReady, routeFrameKey]);

  // ── LIVE USER LOCATION ──
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const map = mapRef.current;

    const SRC = 'user-location';
    const SRC_ACC = 'user-location-accuracy';
    const IDS = ['user-accuracy-fill', 'user-accuracy-line', 'user-dot-pulse', 'user-dot', 'user-dot-core'];

    if (!userLocation) {
      IDS.forEach(id => { if (map.getLayer(id)) map.removeLayer(id); });
      [SRC, SRC_ACC].forEach(id => { if (map.getSource(id)) map.removeSource(id); });
      return;
    }

    const { lat, lng, accuracy } = userLocation;

    // Accuracy is a real-world radius, so it must be a polygon in degrees
    // rather than a fixed pixel circle — it has to shrink as you zoom out.
    const ring: [number, number][] = [];
    const r = Math.min(Math.max(accuracy ?? 0, 0), 5000);
    if (r > 0) {
      const dLat = r / 111320;
      const dLng = r / (111320 * Math.cos((lat * Math.PI) / 180) || 1);
      for (let i = 0; i <= 64; i++) {
        const t = (i / 64) * 2 * Math.PI;
        ring.push([lng + dLng * Math.cos(t), lat + dLat * Math.sin(t)]);
      }
    }

    const point = {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [lng, lat] } }],
    };
    const accFc = {
      type: 'FeatureCollection',
      features: ring.length
        ? [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] } }]
        : [],
    };

    if (!map.getSource(SRC)) map.addSource(SRC, { type: 'geojson', data: point as never });
    else (map.getSource(SRC) as maplibregl.GeoJSONSource).setData(point as never);
    if (!map.getSource(SRC_ACC)) map.addSource(SRC_ACC, { type: 'geojson', data: accFc as never });
    else (map.getSource(SRC_ACC) as maplibregl.GeoJSONSource).setData(accFc as never);

    if (!map.getLayer('user-accuracy-fill')) {
      map.addLayer({ id: 'user-accuracy-fill', type: 'fill', source: SRC_ACC, paint: { 'fill-color': '#4285F4', 'fill-opacity': 0.12 } });
    }
    if (!map.getLayer('user-accuracy-line')) {
      map.addLayer({ id: 'user-accuracy-line', type: 'line', source: SRC_ACC, paint: { 'line-color': '#4285F4', 'line-width': 1, 'line-opacity': 0.35 } });
    }
    if (!map.getLayer('user-dot-pulse')) {
      map.addLayer({ id: 'user-dot-pulse', type: 'circle', source: SRC, paint: { 'circle-radius': 8, 'circle-color': '#4285F4', 'circle-opacity': 0.35 } });
    }
    if (!map.getLayer('user-dot')) {
      map.addLayer({ id: 'user-dot', type: 'circle', source: SRC, paint: { 'circle-radius': 7, 'circle-color': '#FFFFFF' } });
    }
    if (!map.getLayer('user-dot-core')) {
      map.addLayer({ id: 'user-dot-core', type: 'circle', source: SRC, paint: { 'circle-radius': 5, 'circle-color': '#4285F4' } });
    }
  }, [mapReady, userLocation]);

  // Pulse the halo. rAF-driven, so it stops when the tab is backgrounded.
  useEffect(() => {
    if (!mapReady || !mapRef.current || !userLocation) return;
    const map = mapRef.current;
    let raf = 0;
    const started = performance.now();
    const tick = (now: number) => {
      if (map.getLayer('user-dot-pulse')) {
        const t = ((now - started) % 2000) / 2000;
        map.setPaintProperty('user-dot-pulse', 'circle-radius', 8 + t * 22);
        map.setPaintProperty('user-dot-pulse', 'circle-opacity', 0.35 * (1 - t));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [mapReady, userLocation]);

  // Keep the refs the cockpit loop reads pointed at the latest render.
  useEffect(() => { dataRef.current = data; });
  useEffect(() => { cockpitGrabRef.current = onCockpitGrab; cockpitLostRef.current = onCockpitLost; cockpitRouteRef.current = cockpitRoute; cockpitTargetRef.current = cockpitTarget; cockpitSatFailedRef.current = onCockpitSatelliteFailed; if (!cockpitTarget) probedSatelliteRideRef.current = null; });
  useEffect(() => { routeFlightRef.current = routeFlight; routeFlightCbRef.current = { onRouteFlightProgress, onRouteFlightEnd, onRouteFlightGrab }; routePickRef.current = routePickMode; routePickCbRef.current = onRoutePick; placePickRef.current = placePickMode; placePickCbRef.current = onPlacePick; });

  /* ── FLY THE ROUTE (lib/route-flight) ──
     A scenic camera tour along the planned route: pitched, bearing
     following the road, a position marker and the flown-so-far line
     drawn over the route. No instruments — this is a tour, not the
     cockpit. The clock lives here; the page owns play/pause/exit via
     the `playing` flag in a ref, so pausing never restarts the tour.
     Every map touch is guarded: the style must be loaded before the
     flight's layers are (re)added, and construction errors degrade
     to a camera-only flight rather than throwing into the page. */
  useEffect(() => {
    if (!mapReady || !mapRef.current || !routeFlight) return;
    const map = mapRef.current;
    const path = buildRoutePath(routeFlight.coordinates);
    if (path.coords.length < 2 || path.total <= 0) return;
    const seq = routeFlight.seq;
    const durationMs = routeFlightDurationMs(path.total);
    const zoom = routeFlightZoom(path.total);

    const SRC_POS = 'route-flight-position';
    const SRC_FLOWN = 'route-flight-flown';
    const LYR_FLOWN = 'route-flight-flown-line';
    const LYR_HALO = 'route-flight-pos-halo';
    const LYR_DOT = 'route-flight-pos-dot';
    const emptyFc = { type: 'FeatureCollection' as const, features: [] as GeoJSON.Feature[] };

    const ensureLayers = () => {
      try {
        if (!map.isStyleLoaded()) return;
        if (!map.getSource(SRC_FLOWN)) map.addSource(SRC_FLOWN, { type: 'geojson', data: emptyFc });
        if (!map.getSource(SRC_POS)) map.addSource(SRC_POS, { type: 'geojson', data: emptyFc });
        if (!map.getLayer(LYR_FLOWN)) {
          map.addLayer({
            id: LYR_FLOWN, type: 'line', source: SRC_FLOWN,
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: { 'line-color': '#FFD76A', 'line-width': 3, 'line-opacity': 0.9 },
          });
        }
        if (!map.getLayer(LYR_HALO)) {
          map.addLayer({
            id: LYR_HALO, type: 'circle', source: SRC_POS,
            paint: { 'circle-radius': 13, 'circle-color': '#FFD76A', 'circle-opacity': 0.25 },
          });
        }
        if (!map.getLayer(LYR_DOT)) {
          map.addLayer({
            id: LYR_DOT, type: 'circle', source: SRC_POS,
            paint: {
              'circle-radius': 6, 'circle-color': '#FFD76A',
              'circle-stroke-width': 2, 'circle-stroke-color': '#1A1405',
            },
          });
        }
      } catch { /* style mid-swap — the next frame retries */ }
    };
    const teardown = () => {
      try {
        [LYR_DOT, LYR_HALO, LYR_FLOWN].forEach((id) => { if (map.getLayer(id)) map.removeLayer(id); });
        [SRC_POS, SRC_FLOWN].forEach((id) => { if (map.getSource(id)) map.removeSource(id); });
      } catch { /* map already gone */ }
    };
    const setData = (id: string, features: GeoJSON.Feature[]) => {
      try {
        const src = map.getSource(id) as maplibregl.GeoJSONSource | undefined;
        src?.setData({ type: 'FeatureCollection', features });
      } catch { /* style mid-swap */ }
    };

    let raf = 0;
    let travelledMs = 0;
    let lastTs: number | null = null;
    let lastProgressAt = 0;
    let lastSourceDist = -1;
    let ended = false;
    const startPose = sampleRoute(path, 0);
    let bearing = startPose ? startPose.bearing : map.getBearing();

    const grab = () => {
      const spec = routeFlightRef.current;
      if (spec && spec.seq === seq && spec.playing) routeFlightCbRef.current.onRouteFlightGrab?.();
    };
    const canvas = map.getCanvas();
    canvas.addEventListener('pointerdown', grab);
    canvas.addEventListener('wheel', grab, { passive: true });

    const tick = (ts: number) => {
      raf = requestAnimationFrame(tick);
      const spec = routeFlightRef.current;
      if (!spec || spec.seq !== seq) return; // a newer flight (or exit) owns the camera now
      if (lastTs === null) lastTs = ts;
      // The clamp keeps a long stall (background tab, slow first frame)
      // from teleporting the tour, but stays generous: at the ~4 fps a
      // software-rendered headless browser manages, a 100 ms cap would
      // run the clock at a fraction of real time.
      const dt = Math.min(250, ts - lastTs);
      lastTs = ts;
      if (!spec.playing || ended) return;

      travelledMs += dt;
      const fraction = Math.min(1, travelledMs / durationMs);
      const distance = fraction * path.total;
      const pose = sampleRoute(path, distance);
      if (!pose) return;
      bearing = turnToward(bearing, pose.bearing, (ROUTE_FLIGHT_TURN_DEG_PER_SEC * dt) / 1000);
      try {
        map.jumpTo({ center: [pose.lng, pose.lat], bearing, pitch: ROUTE_FLIGHT_PITCH, zoom });
      } catch { /* map mid-teardown */ }

      ensureLayers();
      if (Math.abs(distance - lastSourceDist) >= 3 || fraction >= 1) {
        lastSourceDist = distance;
        setData(SRC_POS, [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [pose.lng, pose.lat] } }]);
        const flown = flownCoords(path, distance);
        setData(SRC_FLOWN, flown.length > 1
          ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: flown } }]
          : []);
      }
      if (ts - lastProgressAt >= 150 || fraction >= 1) {
        lastProgressAt = ts;
        routeFlightCbRef.current.onRouteFlightProgress?.(fraction);
      }
      if (fraction >= 1) {
        ended = true;
        routeFlightCbRef.current.onRouteFlightEnd?.();
      }
    };
    raf = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(raf);
      canvas.removeEventListener('pointerdown', grab);
      canvas.removeEventListener('wheel', grab);
      teardown();
    };
    // The flight is keyed by seq: a new seq is a new tour of (possibly) the
    // same road. `playing` deliberately is NOT a dependency — the loop
    // reads it from the ref so pause/resume never resets the clock.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapReady, routeFlight?.seq, routeFlight?.coordinates]);

  /* ── ROUTE ENDPOINT PICKING ──
     While Directions is armed, the next map click is an endpoint, not an
     entity selection: the canvas wears a crosshair and clicks report up. */
  useEffect(() => {
    if (!mapReady || !mapRef.current || !routePickMode) return;
    const map = mapRef.current;
    const canvas = map.getCanvas();
    const prevCursor = canvas.style.cursor;
    canvas.style.cursor = 'crosshair';
    const onClick = (e: maplibregl.MapMouseEvent) => {
      routePickCbRef.current?.({ lat: e.lngLat.lat, lng: e.lngLat.lng });
    };
    map.on('click', onClick);
    return () => {
      map.off('click', onClick);
      try { canvas.style.cursor = prevCursor; } catch { /* map gone */ }
    };
  }, [mapReady, routePickMode]);

  /* ── PLACE DOSSIER PICKING ──
     While the dossier is armed, the next map click is its spot, not an
     entity selection: same contract as route picking — crosshair
     canvas, click reported up, guarded on the map being ready. */
  useEffect(() => {
    if (!mapReady || !mapRef.current || !placePickMode) return;
    const map = mapRef.current;
    const canvas = map.getCanvas();
    const prevCursor = canvas.style.cursor;
    canvas.style.cursor = 'crosshair';
    const onClick = (e: maplibregl.MapMouseEvent) => {
      placePickCbRef.current?.({ lat: e.lngLat.lat, lng: e.lngLat.lng });
    };
    map.on('click', onClick);
    return () => {
      map.off('click', onClick);
      try { canvas.style.cursor = prevCursor; } catch { /* map gone */ }
    };
  }, [mapReady, placePickMode]);

  /* ── COCKPIT SKY (lib/cockpit-pfd) ──
     At the ride's 76° pitch the ground plane runs out before the top
     of the screen, and what showed beyond it was the basemap style's
     flat background colour — a white/grey bar over a moving satellite
     earth. While a ride is on, the map's own sky takes that region
     instead: an atmospheric gradient painted by the renderer into the
     same canvas as the ground (so the sensor looks, which filter the
     canvas, treat the sky like the rest of the world), with the fog
     blends melting the far ground into the horizon haze. The sky the
     map already had is captured on the way in and put back verbatim
     on the way out — the globe's space sky included; setSky with no
     sky removes one the map never had. Keyed to the theme, not the
     basemap, so a satellite-failure fallback keeps the same sky.
     The band BELOW the horizon line, past the far edge of the tiles,
     is beyond the sky program's reach (it writes only above the
     line, and the background layer paints only under tiles) — a
     custom wedge layer (lib/ride-wedge-layer) fills it from inside
     the canvas with the same horizon colour, on the same
     enter/exit lifecycle. */
  const rideSkyRestoreRef = useRef<{ captured: boolean; sky: ReturnType<maplibregl.Map['getSky']> | undefined }>({
    captured: false, sky: undefined,
  });
  /* The wedge below the horizon (lib/ride-wedge-layer): a custom
     canvas layer wearing the sky's horizon colour, added for the
     ride and removed after it. Its colour lives in a ref the layer
     reads per frame, so a theme flip mid-ride recolours it. */
  const rideWedgeColorRef = useRef<string>('#cfe2f2');
  const rideWedgeLayerRef = useRef<ReturnType<typeof createRideWedgeLayer> | null>(null);
  const rideWedgeAddedRef = useRef(false);
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const map = mapRef.current;
    const spec = rideSkySpec(!!cockpitTarget, theme);
    try {
      if (spec) {
        if (!rideSkyRestoreRef.current.captured) {
          let previous: ReturnType<maplibregl.Map['getSky']> | undefined;
          try { previous = map.getSky(); } catch { previous = undefined; }
          rideSkyRestoreRef.current = { captured: true, sky: previous };
        }
        map.setSky(spec);
        rideWedgeColorRef.current = spec['horizon-color'];
        if (!rideWedgeAddedRef.current && !map.getLayer(RIDE_WEDGE_LAYER_ID)) {
          if (!rideWedgeLayerRef.current) {
            rideWedgeLayerRef.current = createRideWedgeLayer(rideWedgeColorRef);
          }
          const firstLayerId = map.getStyle()?.layers?.[0]?.id;
          if (firstLayerId) map.addLayer(rideWedgeLayerRef.current, firstLayerId);
          else map.addLayer(rideWedgeLayerRef.current);
          rideWedgeAddedRef.current = true;
        }
        map.triggerRepaint();
      } else if (rideSkyRestoreRef.current.captured) {
        const previous = rideSkyRestoreRef.current.sky;
        rideSkyRestoreRef.current = { captured: false, sky: undefined };
        /* A captured "no sky" restores by passing none — MapLibre's
           runtime removes the sky for a missing spec, though its
           public typing only admits a spec object; hence the cast. */
        map.setSky(previous as maplibregl.SkySpecification);
        if (rideWedgeAddedRef.current) {
          rideWedgeAddedRef.current = false;
          if (map.getLayer(RIDE_WEDGE_LAYER_ID)) map.removeLayer(RIDE_WEDGE_LAYER_ID);
        }
        map.triggerRepaint();
      }
    } catch (e) { console.warn('[OSIRIS] Suppressed error:', e instanceof Error ? e.message : e); }
  }, [mapReady, cockpitTarget, theme, projection]);

  // ── COCKPIT FOLLOW (lib/cockpit) ──
  // A rAF loop glides the camera along with the ridden aircraft: the
  // smoother dead-reckons between feed fixes and blends each correction, so
  // the world turns with the plane instead of jumping at every poll. The map
  // is padded at the top so the aircraft sits low in the frame and the view
  // ahead — the way the pilot sees it — fills the screen. The aircraft's
  // bucket icon is filtered out for the duration; the dedicated cockpit
  // marker (smoothed pose, every frame) replaces it.
  useEffect(() => {
    if (!mapReady || !mapRef.current || !cockpitTarget) return;
    const map = mapRef.current;
    const icao = cockpitTarget.icao24;
    const locked = cockpitTarget.locked;
    cockpitActiveRef.current = true;
    popupRef.current?.remove();

    const FLIGHT_LAYERS = ['fl-commercial', 'fl-private', 'fl-jets', 'fl-military'];
    FLIGHT_LAYERS.forEach(id => {
      if (map.getLayer(id)) {
        try { map.setFilter(id, ['!=', ['get', 'icao24'], icao] as never); } catch { /* style not settled */ }
      }
    });
    /* Framing (lib/cockpit-pfd): the glass PFD band occupies the bottom
       of the screen, so the map pads for it — the aircraft is framed in
       the clear area above the instruments, low in that area, with the
       world ahead filling the stage, never behind the glass. The band
       is measured in the DOM when it can be (its height rides the
       safe-area inset); the shipped band heights are the fallback.
       Recomputed on resize — a phone rotating mid-ride reframes too. */
    const applyRidePadding = () => {
      const container = containerRef.current;
      if (!container) return;
      let occupiedBottom = (container.clientWidth >= 768 ? PFD_BAND_HEIGHT_DESKTOP_PX : PFD_BAND_HEIGHT_MOBILE_PX) + 18;
      const band = document.querySelector('[data-cockpit-band]');
      if (band) {
        const bandRect = band.getBoundingClientRect();
        const boxRect = container.getBoundingClientRect();
        if (bandRect.height > 0) occupiedBottom = Math.max(24, Math.round(boxRect.bottom - bandRect.top) + 10);
      }
      const padding = cockpitRidePadding(container.clientHeight, occupiedBottom);
      try { map.setPadding({ top: padding.top, bottom: padding.bottom, left: 0, right: 0 }); } catch { /* mid-teardown */ }
    };
    applyRidePadding();
    window.addEventListener('resize', applyRidePadding);

    const start = map.getCenter();
    const smoother = createFollowSmoother({ lat: start.lat, lng: start.lng, bearingDeg: map.getBearing() });
    let icon = 'plane-cyan';
    /* Absence from COMPLETE payloads only, accumulated per pullFix tick —
       a partial first-wave payload does not contain most of the sky, so
       absence from it is no-new-data and must not age the target toward
       "lost" (lib/cockpit's absence accounting; the 2026-10-26 fix). */
    let absenceMs = 0;
    let wasAirborne = false;
    let lostFired = false;
    /* The last fix handed to the smoother. Feed rows carry no timestamp
       of their own, so advanceFix keeps a repeated row on the original
       clock — a stale snapshot re-read every second must not keep the
       dead reckoning at age zero (see lib/cockpit). */
    let lastFix: CockpitFix | null = null;

    /* The least of a feed row the follow loop reads. */
    interface FeedRow { icao24?: string; lat: number; lng: number; heading?: number; speed_knots?: number | null; grounded?: boolean }
    const pullFix = () => {
      const d = dataRef.current as {
        commercial_flights?: FeedRow[]; private_flights?: FeedRow[];
        private_jets?: FeedRow[]; military_flights?: FeedRow[];
        partial?: unknown;
      } | null;
      const partialNow = d?.partial === true;
      const buckets: Array<[FeedRow[] | undefined, string]> = [
        [d?.commercial_flights, 'plane-cyan'],
        [d?.private_flights, 'plane-green'],
        [d?.private_jets, 'plane-pink'],
        [d?.military_flights, 'plane-red'],
      ];
      for (const [arr, bucketIcon] of buckets) {
        const f = (arr || []).find((x) => x?.icao24 === icao);
        if (!f || !Number.isFinite(f.lat) || !Number.isFinite(f.lng)) continue;
        absenceMs = nextAbsenceMs(absenceMs, true, partialNow, 1000);
        icon = bucketIcon;
        if (!f.grounded) wasAirborne = true;
        if (f.grounded && wasAirborne && !lostFired) {
          lostFired = true;
          cockpitLostRef.current?.('landed');
          return;
        }
        const fix = advanceFix(lastFix, {
          lat: f.lat, lng: f.lng,
          headingDeg: f.heading || 0,
          speedKnots: f.speed_knots || 0,
          grounded: f.grounded,
        }, Date.now());
        lastFix = fix;
        smoother.pushFix(fix);
        return;
      }
      absenceMs = nextAbsenceMs(absenceMs, false, partialNow, 1000);
    };
    pullFix();
    const fixTimer = setInterval(pullFix, 1000);

    // A real gesture pauses the follow; our own jumpTo moves carry no
    // originalEvent, so the loop can never trip this and cancel itself.
    const onGesture = (e: { originalEvent?: unknown }) => { if (e?.originalEvent) cockpitGrabRef.current?.(); };
    map.on('dragstart', onGesture);
    map.on('zoomstart', onGesture);
    map.on('rotatestart', onGesture);
    map.on('pitchstart', onGesture);

    /* Grab detection, sensed on the canvas itself. MapLibre's drag
       events cannot be the only trigger: the follow drive jumpTo's every
       frame, and each programmatic move pre-empts the pending drag
       handler before it can activate — under a real ride a genuine drag
       neither pans nor ever fires dragstart (proven against the bare
       map and the assembled app; see the round-2 cockpit report). So
       the ride watches the pointer directly: pressing the canvas holds
       the drive at once; moving past a small threshold is the grab —
       with the drive held, MapLibre's own handler activates and the
       rest of the drag pans normally; releasing a press that never
       moved hands the drive straight back, so a tap cannot strand the
       ride paused. A wheel turn is unambiguous intent and grabs at
       once. The MapLibre listeners above stay as a second path (they
       fire once the drive is held; the reducer makes GRAB idempotent). */
    let driveHeld = false;
    let downPoint: { x: number; y: number } | null = null;
    let grabbed = false;
    const canvasBox = map.getCanvasContainer();
    const onPointerDown = (e: PointerEvent) => {
      downPoint = { x: e.clientX, y: e.clientY };
      driveHeld = true;
    };
    const onPointerMove = (e: PointerEvent) => {
      if (!downPoint || grabbed) return;
      if (Math.hypot(e.clientX - downPoint.x, e.clientY - downPoint.y) >= 6) {
        grabbed = true;
        cockpitGrabRef.current?.();
      }
    };
    const onPointerRelease = () => {
      downPoint = null;
      if (!grabbed) driveHeld = false;
    };
    const onWheelGrab = () => { cockpitGrabRef.current?.(); };
    canvasBox.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerRelease);
    window.addEventListener('pointercancel', onPointerRelease);
    window.addEventListener('blur', onPointerRelease);
    canvasBox.addEventListener('wheel', onWheelGrab, { passive: true });


    let raf = 0;
    const frame = () => {
      raf = requestAnimationFrame(frame);
      if (!lostFired && absenceIsLoss(absenceMs)) {
        lostFired = true;
        cockpitLostRef.current?.('lost');
      }
      const pose = smoother.sample(Date.now());
      if (!pose) return;
      try {
        const src = map.getSource('cockpit-plane') as maplibregl.GeoJSONSource | undefined;
        if (src) {
          src.setData({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [pose.lng, pose.lat] },
            properties: { heading: Math.round(pose.bearingDeg), icon },
          } as never);
        }
        const routeSrc = map.getSource('cockpit-route') as maplibregl.GeoJSONSource | undefined;
        if (routeSrc) {
          routeSrc.setData({
            type: 'FeatureCollection',
            features: routeLineFeatures(pose, cockpitRouteRef.current ?? { track: [], destination: null }),
          } as never);
        }
        if (locked && !driveHeld) {
          map.jumpTo({
            center: [pose.lng, pose.lat],
            bearing: pose.bearingDeg,
            zoom: COCKPIT_ZOOM,
            pitch: COCKPIT_PITCH,
          });
        }
      } catch { /* map mid-teardown */ }
    };
    raf = requestAnimationFrame(frame);

    return () => {
      cockpitActiveRef.current = false;
      window.removeEventListener('resize', applyRidePadding);
      cancelAnimationFrame(raf);
      clearInterval(fixTimer);
      map.off('dragstart', onGesture);
      map.off('zoomstart', onGesture);
      map.off('rotatestart', onGesture);
      map.off('pitchstart', onGesture);
      canvasBox.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerRelease);
      window.removeEventListener('pointercancel', onPointerRelease);
      window.removeEventListener('blur', onPointerRelease);
      canvasBox.removeEventListener('wheel', onWheelGrab);
      FLIGHT_LAYERS.forEach(id => {
        if (map.getLayer(id)) {
          try { map.setFilter(id, null as never); } catch { /* style not settled */ }
        }
      });
      try { map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 }); } catch { /* mid-teardown */ }
      try {
        const src = map.getSource('cockpit-plane') as maplibregl.GeoJSONSource | undefined;
        if (src) src.setData(EMPTY_FC as never);
        const routeSrc = map.getSource('cockpit-route') as maplibregl.GeoJSONSource | undefined;
        if (routeSrc) routeSrc.setData(EMPTY_FC as never);
      } catch { /* mid-teardown */ }
    };
  }, [mapReady, cockpitTarget]);

  // ── FOLLOW MODE ──
  useEffect(() => {
    if (!mapReady || !mapRef.current || !followUser) return;
    const map = mapRef.current;
    // originalEvent is only set when a real input device drove the change, so
    // the easeTo below cannot trip this and cancel its own follow.
    const onGesture = (e: any) => { if (e?.originalEvent) onFollowInterrupt?.(); };
    map.on('dragstart', onGesture);
    map.on('zoomstart', onGesture);
    map.on('rotatestart', onGesture);
    map.on('pitchstart', onGesture);
    return () => {
      map.off('dragstart', onGesture);
      map.off('zoomstart', onGesture);
      map.off('rotatestart', onGesture);
      map.off('pitchstart', onGesture);
    };
  }, [mapReady, followUser, onFollowInterrupt]);

  // Recentering runs on every position fix, so without the handover above the
  // map fights the operator: zoom out to look ahead and the next GPS tick drags
  // the camera back to 16.5. Follow itself is unchanged and resumes on recenter.
  useEffect(() => {
    if (!mapReady || !mapRef.current || !followUser || !userLocation) return;
    // While navigating, sit close in and rotate the map so travel direction is
    // "up" — reading a turn off a north-locked map at speed does not work.
    mapRef.current.easeTo({
      center: [userLocation.lng, userLocation.lat],
      ...(navigating
        ? {
            zoom: Math.max(mapRef.current.getZoom(), 16.5),
            pitch: 50,
            ...(typeof userLocation.heading === 'number' && !Number.isNaN(userLocation.heading)
              ? { bearing: userLocation.heading }
              : {}),
          }
        : {}),
      duration: 700,
    });
  }, [mapReady, followUser, userLocation, navigating]);

  // Restore the selected view only when guidance ends, not on first map load.
  useEffect(() => {
    const ended = wasNavigating.current && !navigating;
    wasNavigating.current = navigating;
    if (!mapReady || !mapRef.current || !ended) return;
    const map = mapRef.current;
    const pitch = projection === 'mercator' ? 0 : activeLayers.terrain_3d ? 50 : terrainEnabled && map.getZoom() >= 10 ? 45 : 20;
    map.easeTo({ pitch, bearing: 0, duration: 600 });
  }, [mapReady, navigating, projection, terrainEnabled, activeLayers.terrain_3d]);

  // ── AIRPORTS FOR WATCHED AIRCRAFT ──
  // The endpoints that survived corroboration against the aircraft's reported
  // track — where the leg began and where it is booked to end.
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const map = mapRef.current;
    const SRC = 'watched-airports';
    const IDS = ['watched-airport-glow', 'watched-airport-dot', 'watched-airport-label'];

    // The same airport can serve several watched aircraft — draw it once.
    const seen = new Set<string>();
    const features = Object.values(aircraftAirports).flat()
      .filter((a) => {
        if (!a || seen.has(a.icao)) return false;
        seen.add(a.icao);
        return true;
      })
      .map((a) => ({
        type: 'Feature' as const,
        properties: { label: a.iata || a.icao, city: a.city || '' },
        geometry: { type: 'Point' as const, coordinates: [a.lng, a.lat] },
      }));

    if (features.length === 0) {
      IDS.forEach((id) => { if (map.getLayer(id)) map.removeLayer(id); });
      if (map.getSource(SRC)) map.removeSource(SRC);
      return;
    }

    const fc = { type: 'FeatureCollection' as const, features };
    if (!map.getSource(SRC)) map.addSource(SRC, { type: 'geojson', data: fc as never });
    else (map.getSource(SRC) as maplibregl.GeoJSONSource).setData(fc as never);

    if (!map.getLayer('watched-airport-glow')) {
      map.addLayer({
        id: 'watched-airport-glow', type: 'circle', source: SRC,
        paint: { 'circle-radius': 13, 'circle-color': '#FFB300', 'circle-opacity': 0.16, 'circle-blur': 0.8 },
      });
    }
    if (!map.getLayer('watched-airport-dot')) {
      map.addLayer({
        id: 'watched-airport-dot', type: 'circle', source: SRC,
        paint: {
          'circle-radius': 5,
          'circle-color': '#FFFFFF',
          'circle-stroke-width': 2,
          'circle-stroke-color': '#FFB300',
        },
      });
    }
    if (!map.getLayer('watched-airport-label')) {
      map.addLayer({
        id: 'watched-airport-label', type: 'symbol', source: SRC,
        layout: {
          'text-field': ['get', 'label'],
          'text-size': 11,
          'text-font': ['Open Sans Bold'],
          'text-offset': [0, 1.6],
          'text-allow-overlap': true,
        },
        paint: { 'text-color': '#FFB300', 'text-halo-color': '#0C0E1A', 'text-halo-width': 1.5 },
      });
    }
  }, [mapReady, aircraftAirports]);

  // ── ARCGIS LAYERS ──
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const map = mapRef.current;
    const currentLayers = arcgisLayers || [];
    const currentIds = currentLayers.map(l => l.id);

    prevArcgisLayersRef.current.forEach(id => {
      if (!currentIds.includes(id)) {
        const sourceId = `arcgis-${id}`;
        if (map.getLayer(`${sourceId}-fill`)) map.removeLayer(`${sourceId}-fill`);
        if (map.getLayer(`${sourceId}-line`)) map.removeLayer(`${sourceId}-line`);
        if (map.getLayer(`${sourceId}-circle`)) map.removeLayer(`${sourceId}-circle`);
        if (map.getSource(sourceId)) map.removeSource(sourceId);
      }
    });
    prevArcgisLayersRef.current = currentIds;

    currentLayers.forEach(layer => {
      const sourceId = `arcgis-${layer.id}`;
      const c = layer.color || '#D4AF37';
      const o = layer.opacity ?? 0.8;
      if (!map.getSource(sourceId)) {
        map.addSource(sourceId, { type: 'geojson', data: layer.geojson });
        // A fill layer with no geometry filter is applied to LineStrings too,
        // and maplibre fills an open path by closing it — which is what draws
        // the triangular wedges across a pipeline or railway dataset. Fill is
        // only ever meaningful for polygons.
        map.addLayer({ id: `${sourceId}-fill`, type: 'fill', source: sourceId, filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': c, 'fill-opacity': o * 0.15, 'fill-outline-color': c } });
        map.addLayer({ id: `${sourceId}-line`, type: 'line', source: sourceId, filter: ['match', ['geometry-type'], ['LineString', 'Polygon'], true, false], paint: { 'line-color': c, 'line-width': ['interpolate', ['linear'], ['zoom'], 4, 0.6, 10, 1.4, 14, 2, 18, 3], 'line-opacity': o } });
        // A fixed radius does not survive a dense dataset: ~1.2k points at
        // city zoom merge into one blob. Scaling with zoom keeps them as
        // discrete stations when you are far out, and readable up close.
        map.addLayer({ id: `${sourceId}-circle`, type: 'circle', source: sourceId, filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-color': c, 'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 1.5, 8, 2.5, 11, 4, 14, 6, 18, 9], 'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 8, 0.4, 14, 1.2], 'circle-stroke-color': '#000', 'circle-opacity': ['interpolate', ['linear'], ['zoom'], 6, 0.55, 12, 0.85] } });
      } else {
        (map.getSource(sourceId) as maplibregl.GeoJSONSource).setData(layer.geojson);
        // Update paint properties for color/opacity changes
        if (map.getLayer(`${sourceId}-fill`)) {
          map.setPaintProperty(`${sourceId}-fill`, 'fill-color', c);
          map.setPaintProperty(`${sourceId}-fill`, 'fill-opacity', o * 0.15);
          map.setPaintProperty(`${sourceId}-fill`, 'fill-outline-color', c);
        }
        if (map.getLayer(`${sourceId}-line`)) {
          map.setPaintProperty(`${sourceId}-line`, 'line-color', c);
          map.setPaintProperty(`${sourceId}-line`, 'line-opacity', o);
        }
        if (map.getLayer(`${sourceId}-circle`)) {
          map.setPaintProperty(`${sourceId}-circle`, 'circle-color', c);
          map.setPaintProperty(`${sourceId}-circle`, 'circle-opacity', o);
        }
      }
    });
  }, [mapReady, arcgisLayers]);

  const drawCbRef = useRef({ onDrawComplete, onDrawProgress, onDrawCancel });
  /** Set by the drawing effect so on-screen buttons can dispatch into it. */
  const drawApplyRef = useRef<((a: DrawAction) => void) | null>(null);
  drawCbRef.current = { onDrawComplete, onDrawProgress, onDrawCancel };

  // ── DRAWING MODE ──
  // A four-mode state machine over one set of map handlers.
  //
  // Every mode collects points; what differs is how many are needed and what
  // geometry they produce. Rectangle and circle are two-click shapes, so the
  // cursor stands in for their second point until it is committed — which is
  // what makes the preview and the final shape come from the same code path
  // instead of two that can disagree.
  //
  // Escape cancels, Backspace removes the last vertex, Enter or a double click
  // finishes. Drawing without an undo is the difference between a tool and a
  // demo: a misplaced vertex twenty clicks in should not cost the whole shape.
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const map = mapRef.current;

    const SRC = 'draw-temp-source';
    const IDS = ['draw-fill-temp', 'draw-line-temp', 'draw-points-temp'];

    const teardown = () => {
      IDS.forEach(id => { if (map.getLayer(id)) map.removeLayer(id); });
      if (map.getSource(SRC)) map.removeSource(SRC);
      drawingCoordsRef.current = [];
      map.getCanvas().style.cursor = '';
      map.doubleClickZoom.enable();
    };

    if (!drawMode) {
      teardown();
      drawCbRef.current.onDrawProgress?.(null);
      return;
    }

    map.doubleClickZoom.disable();
    map.getCanvas().style.cursor = 'crosshair';
    drawingCoordsRef.current = [];

    if (!map.getSource(SRC)) {
      map.addSource(SRC, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      map.addLayer({
        id: 'draw-fill-temp', type: 'fill', source: SRC,
        filter: ['==', ['geometry-type'], 'Polygon'],
        paint: { 'fill-color': '#00E5FF', 'fill-opacity': 0.12 },
      });
      map.addLayer({
        id: 'draw-line-temp', type: 'line', source: SRC,
        filter: ['match', ['geometry-type'], ['LineString', 'Polygon'], true, false],
        paint: { 'line-color': '#00E5FF', 'line-width': 2, 'line-dasharray': [3, 2] },
      });
      map.addLayer({
        id: 'draw-points-temp', type: 'circle', source: SRC,
        filter: ['==', ['geometry-type'], 'MultiPoint'],
        paint: { 'circle-color': '#00E5FF', 'circle-radius': 4, 'circle-stroke-width': 1.5, 'circle-stroke-color': '#04040A' },
      });
    }

    // Declared before paint(), which closes over it. Leaving it below would
    // work only while no call happens in between — a temporal-dead-zone crash
    // waiting for someone to add one.
    let state: DrawState = initialDrawState(drawMode);

    /** Redraw the preview from committed points plus an optional cursor point. */
    const paint = (cursor?: [number, number]) => {
      const committed = state.points;
      const pts = cursor ? [...committed, cursor] : committed;
      const src = map.getSource(SRC) as maplibregl.GeoJSONSource;
      if (!src) return;

      drawCbRef.current.onDrawProgress?.(pts.length ? measure(drawMode, pts) : null);

      if (pts.length === 0) {
        src.setData({ type: 'FeatureCollection', features: [] });
        return;
      }

      const features: any[] = [
        { type: 'Feature', properties: {}, geometry: { type: 'MultiPoint', coordinates: committed } },
      ];

      const geom = buildGeometry(drawMode, pts);
      if (drawMode === 'line') {
        if (pts.length > 1) {
          features.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: geom } });
        }
      } else if (geom.length >= 3) {
        // Show the enclosed area as it will be, not just its outline.
        features.push({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [closeRing(geom)] } });
      } else if (geom.length === 2) {
        features.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: geom } });
      }

      src.setData({ type: 'FeatureCollection', features });
    };

    // The interaction lives in drawReducer, which is unit tested. This is the
    // adapter: map events in, reducer out, preview repainted.
    const apply = (action: DrawAction) => {
      const t = drawReducer(state, action);
      state = t.state;
      drawingCoordsRef.current = state.points;
      if (t.result) drawCbRef.current.onDrawComplete?.(t.result);
      if (t.cancelled) drawCbRef.current.onDrawCancel?.();
      paint();
    };

    let dblGuard = false;

    const onClick = (e: any) => {
      if (dblGuard) return;
      apply({ type: 'click', at: [e.lngLat.lng, e.lngLat.lat] });
    };

    const onMove = (e: any) => {
      if (state.points.length === 0) return;
      paint([e.lngLat.lng, e.lngLat.lat]);
    };

    const onDblClick = (e: any) => {
      e.preventDefault();
      dblGuard = true;
      setTimeout(() => { dblGuard = false; }, 300);
      apply({ type: 'dblclick' });
    };

    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') { ev.preventDefault(); apply({ type: 'cancel' }); }
      else if (ev.key === 'Backspace' || ev.key === 'Delete') { ev.preventDefault(); apply({ type: 'undo' }); }
      else if (ev.key === 'Enter') { ev.preventDefault(); apply({ type: 'finish' }); }
    };
    drawApplyRef.current = apply;

    map.on('click', onClick);
    map.on('mousemove', onMove);
    map.on('dblclick', onDblClick);
    window.addEventListener('keydown', onKey);

    return () => {
      map.off('click', onClick);
      map.off('mousemove', onMove);
      map.off('dblclick', onDblClick);
      window.removeEventListener('keydown', onKey);
      drawApplyRef.current = null;
      teardown();
    };
  }, [mapReady, drawMode]);

  // Buttons dispatch into the same reducer the map events use, so a shape
  // finished by clicking "Finish" is identical to one finished by Enter.
  const lastCmdSeq = useRef(-1);
  useEffect(() => {
    if (!drawCommand || drawCommand.seq === lastCmdSeq.current) return;
    lastCmdSeq.current = drawCommand.seq;
    drawApplyRef.current?.({ type: drawCommand.action } as DrawAction);
  }, [drawCommand]);

  // ── LIVE TRANSIT ── see lib/transit-layer: it draws, polls and animates on its own.
  const onTransitStatusRef = useRef(onTransitStatus);
  useEffect(() => { onTransitStatusRef.current = onTransitStatus; }, [onTransitStatus]);
  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map || !activeLayers.transit) return;
    const detach = attachTransit(map, {
      // Through the map's one popup, so opening a vehicle closes any other card.
      openPopup: (lngLat, html, anchor) => {
        popupRef.current?.remove();
        popupRef.current = new maplibregl.Popup({ closeButton: true, maxWidth: '420px', offset: 14, ...(anchor ? { anchor } : {}) }).setLngLat(lngLat).setHTML(html).addTo(map);
        return popupRef.current;
      },
      onStatus: status => onTransitStatusRef.current?.(status),
      clickableLayers: CLICKABLE_LAYERS,
    });
    return () => {
      detach();
      onTransitStatusRef.current?.(null);
    };
  }, [mapReady, activeLayers.transit]);

  // ── SIMULATED TRAFFIC ── see lib/traffic-sim-layer: invented vehicles on
  // the basemap's roads, for visualisation only — never live traffic data.
  const onTrafficSimStatusRef = useRef(onTrafficSimStatus);
  useEffect(() => { onTrafficSimStatusRef.current = onTrafficSimStatus; }, [onTrafficSimStatus]);
  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map || !activeLayers.traffic_sim) return;
    const detach = attachTrafficSim(map, {
      onStatus: status => onTrafficSimStatusRef.current?.(status),
    });
    return () => {
      detach();
      onTrafficSimStatusRef.current?.(null);
    };
  }, [mapReady, activeLayers.traffic_sim]);

  // ── MAP CENTER REPORTING ──
  useEffect(() => {
    if (!mapReady || !mapRef.current) return;
    const map = mapRef.current;

    const reportCenter = () => {
      const c = map.getCenter();
      const b = map.getBounds();
      onMapCenter?.({
        lat: c.lat,
        lng: c.lng,
        bounds: b ? { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() } : undefined,
      });
    };

    // Fire immediately so panels get initial coordinates
    reportCenter();

    map.on('moveend', reportCenter);
    return () => { map.off('moveend', reportCenter); };
  }, [mapReady, onMapCenter]);

  // Escape clears the selection, the way it cancels a draw — an overlay that
  // can only be dismissed by hitting a 14px target is one that stays open.
  useEffect(() => {
    if (!selectedSat) return;
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') clearSat(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedSat, clearSat]);

  // Zooming past the ceiling takes the satellites off the map, so a readout
  // left over from before the zoom would be describing something no longer
  // there — and its ring and orbit are already gone.
  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map || !selectedSat) return;
    const onZoom = () => { if (map.getZoom() > SAT_MAX_ZOOM) clearSat(); };
    onZoom();
    map.on('zoomend', onZoom);
    return () => { map.off('zoomend', onZoom); };
  }, [mapReady, selectedSat, clearSat]);

  return (
    <>
      <div ref={containerRef} className="absolute inset-0 w-full h-full" />
      {mapReady && mapRef.current && (
        <CctvPreviews
          mapRef={mapRef}
          active={!!activeLayers.cctv && !!activeLayers.cctv_previews}
          onOpen={(cam: PreviewCamera) => onEntityClick?.({ type: 'cctv', ...cam })}
        />
      )}
      {mapReady && (
        <LiveNewsPreviews
          mapRef={mapRef}
          active={!!activeLayers.live_news}
          feeds={data.live_feeds}
          onOpen={(feed: PreviewFeed) => onEntityClick?.({
            type: 'live_news',
            name: feed.name,
            city: feed.city,
            country: feed.country,
            url: feed.url,
            category: feed.category,
            embed_allowed: true,
          })}
        />
      )}
      {selectedSat && <SatelliteCard sat={selectedSat} onClose={clearSat} />}
      {mapReady && !cockpitTarget && <MapControls mapRef={mapRef} onInteract={onFollowInterrupt} />}
      {mapReady && (activeLayers.wind || activeLayers.rain || activeLayers.noaa_radar || activeLayers.goes_ir || activeLayers.lightning || activeLayers.date_compare) && (
        <div className={DOCK}>
          {activeLayers.wind && <WindBar mapRef={mapRef} controls={!!activeLayers.wind_controls} particles={!!activeLayers.wind_particles} onOff={() => onLayerOff?.('wind')} />}
          {activeLayers.rain && <RainBar mapRef={mapRef} mapStyle={mapStyle} controls={!!activeLayers.rain_controls} onOff={() => onLayerOff?.('rain')} />}
          {(activeLayers.noaa_radar || activeLayers.goes_ir || activeLayers.lightning) && (
            <WxImageryBar mapRef={mapRef} mapStyle={mapStyle}
              active={{ radar: !!activeLayers.noaa_radar, satellite: !!activeLayers.goes_ir, lightning: !!activeLayers.lightning }}
              onOff={() => { onLayerOff?.('noaa_radar'); onLayerOff?.('goes_ir'); onLayerOff?.('lightning'); }} />
          )}
          {activeLayers.date_compare && (
            <DateCompareBar mapRef={mapRef} projection={projection}
              onOff={() => onLayerOff?.('date_compare')}
              onSwiped={onDateCompareSwiped} />
          )}
        </div>
      )}
      {mapReady && activeLayers.cyclones && <CycloneLayers mapRef={mapRef} mapStyle={mapStyle} />}
      {mapReady && activeLayers.fire_perimeters && <FirePerimeterLayers mapRef={mapRef} mapStyle={mapStyle} />}
      {mapReady && activeLayers.launches && <LaunchLayers mapRef={mapRef} mapStyle={mapStyle} />}
      {mapReady && activeLayers.dsn && <DsnLayers mapRef={mapRef} mapStyle={mapStyle} />}
      {mapReady && activeLayers.street_photos && <StreetPhotoLayers mapRef={mapRef} mapStyle={mapStyle} />}
    </>
  );
}

export default memo(OsirisMap);
