'use client';

import { useEffect, useRef, useState } from 'react';
import { Popup, type GeoJSONSource, type Map as MlMap, type MapLayerMouseEvent } from 'maplibre-gl';
import { escapeHtml } from '@/lib/cyclones';
import { dsnToGeoJson, type DsnPopupContact, type DsnSnapshot } from '@/lib/dsn';

/**
 * OSIRIS — the Deep Space Network layer: one marker per DSN complex
 * (Goldstone / Madrid / Canberra) from /api/dsn (NASA's DSN Now feed,
 * polled server-side). Refreshed every minute — the route's own cache
 * is 60 s, so this tracks the feed's real cadence.
 *
 * Honesty: the popup lists only the contacts the feed reports, with
 * the signal directions it reports. A complex with no reported
 * contact says exactly that.
 */

const SOURCE = 'dsn';
const ATTRIBUTION = 'Deep Space Network © NASA DSN Now';
const EMPTY: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
const LAYERS = ['dsn-site-points', 'dsn-site-count', 'dsn-site-label'] as const;

function popupHtml(p: Record<string, unknown>): string {
  const name = escapeHtml(p.name ?? '');
  const place = escapeHtml(p.place ?? '');
  let contacts: DsnPopupContact[] = [];
  try { contacts = JSON.parse(String(p.contactsJson ?? '[]')) as DsnPopupContact[]; } catch { contacts = []; }
  const rows = contacts.length
    ? contacts.map(c => `<div style="margin-top:5px;font-size:11px">
        <span style="font-weight:600">${escapeHtml(c.dish)}</span>
        <span style="opacity:.85"> · ${escapeHtml(c.name)}</span>
        ${c.dirs ? `<span style="opacity:.6"> ${escapeHtml(c.dirs)}</span>` : ''}
      </div>`).join('')
    : '<div style="opacity:.65;font-size:11px;margin-top:5px">No spacecraft contact reported right now.</div>';
  return `<div style="font-family:ui-monospace,monospace;color:#fff;min-width:210px;max-width:280px;background:rgba(4,4,10,0.88);border:1px solid rgba(255,255,255,0.14);border-radius:8px;padding:8px 10px;backdrop-filter:blur(8px)">
    <div style="font-size:12px;font-weight:600;letter-spacing:.04em">📡 ${name} DSN</div>
    ${place ? `<div style="opacity:.6;font-size:10px;margin-top:1px">${place}</div>` : ''}
    ${rows}
    <div style="opacity:.45;font-size:10px;margin-top:5px">↑ sending · ↓ receiving · NASA DSN Now — full detail in the DSN panel</div></div>`;
}

export default function DsnLayers({ mapRef, mapStyle }: {
  mapRef: React.RefObject<MlMap | null>;
  mapStyle?: string;
}) {
  const [fc, setFc] = useState<GeoJSON.FeatureCollection>(EMPTY);
  const fcRef = useRef<GeoJSON.FeatureCollection>(EMPTY);
  const seededRef = useRef<GeoJSON.FeatureCollection | null>(null);
  const popup = useRef<Popup | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = () => fetch('/api/dsn')
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((body: { snapshot?: DsnSnapshot }) => {
        if (cancelled || !body?.snapshot) return;
        const next = dsnToGeoJson(body.snapshot);
        fcRef.current = next;
        setFc(next);
      })
      .catch(() => { /* keep the last good collection */ });
    load();
    const iv = setInterval(load, 60_000);
    return () => { cancelled = true; clearInterval(iv); };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    void mapStyle;
    // Same self-healing contract as the launches layer: the app
    // re-applies styles during boot and a setStyle wipes foreign
    // sources/layers wholesale, so ensure() is idempotent and re-runs
    // on every styledata.
    const ensure = () => {
      try {
        if (!map.getSource(SOURCE)) {
          map.addSource(SOURCE, { type: 'geojson', data: fcRef.current, attribution: ATTRIBUTION });
          seededRef.current = fcRef.current;
        } else if (seededRef.current !== fcRef.current) {
          (map.getSource(SOURCE) as GeoJSONSource).setData(fcRef.current);
          seededRef.current = fcRef.current;
        }
        if (!map.getLayer('dsn-site-points')) {
          map.addLayer({
            id: 'dsn-site-points', type: 'circle', source: SOURCE,
            paint: {
              'circle-radius': ['interpolate', ['linear'], ['zoom'], 2, 6, 8, 9],
              'circle-color': '#7C4DFF', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1.4,
            },
          });
          map.addLayer({
            id: 'dsn-site-label', type: 'symbol', source: SOURCE,
            layout: {
              'text-field': ['get', 'name'], 'text-size': 11, 'text-offset': [0, 1.3], 'text-anchor': 'top',
              'text-font': ['Noto Sans Regular'], 'text-allow-overlap': false,
            },
            paint: { 'text-color': '#D1C4E9', 'text-halo-color': 'rgba(0,0,0,0.75)', 'text-halo-width': 1.2 },
          });
          map.addLayer({
            id: 'dsn-site-count', type: 'symbol', source: SOURCE,
            layout: {
              'text-field': ['to-string', ['get', 'activeCount']], 'text-size': 10,
              'text-font': ['Noto Sans Regular'], 'text-allow-overlap': true,
            },
            paint: { 'text-color': '#ffffff' },
          });
        }
      } catch (e) {
        console.warn('[OSIRIS] dsn layer:', e);
      }
    };
    ensure();
    map.on('styledata', ensure);
    const onClick = (e: MapLayerMouseEvent) => {
      const f = e.features?.[0];
      if (!f) return;
      popup.current?.remove();
      popup.current = new Popup({ closeButton: true, closeOnClick: true, className: 'osiris-dsn-popup' })
        .setLngLat(e.lngLat)
        .setHTML(popupHtml((f.properties ?? {}) as Record<string, unknown>))
        .addTo(map);
    };
    const onEnter = () => { map.getCanvas().style.cursor = 'pointer'; };
    const onLeave = () => { map.getCanvas().style.cursor = ''; };
    map.on('click', 'dsn-site-points', onClick);
    map.on('mouseenter', 'dsn-site-points', onEnter);
    map.on('mouseleave', 'dsn-site-points', onLeave);
    return () => {
      map.off('styledata', ensure);
      map.off('click', 'dsn-site-points', onClick);
      map.off('mouseenter', 'dsn-site-points', onEnter);
      map.off('mouseleave', 'dsn-site-points', onLeave);
    };
  }, [mapRef, fc, mapStyle]);

  // Unmount: the layer comes off the map entirely.
  useEffect(() => {
    return () => {
      const map = mapRef.current;
      if (!map) return;
      try {
        popup.current?.remove();
        for (const id of LAYERS) if (map.getLayer(id)) map.removeLayer(id);
        if (map.getSource(SOURCE)) map.removeSource(SOURCE);
      } catch { /* map already gone */ }
    };
  }, [mapRef]);

  return null;
}
