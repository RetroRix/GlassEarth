/* ═══════════════════════════════════════════════════════════════
   External tracker link-outs for one aircraft.

   The map popup has always linked out to FlightAware, ADS-B
   Exchange and RadarBox; the Flight Watch panel (#17) carries the
   same set plus Flightradar24, whose /data/flights/<callsign> page
   resolves ICAO callsigns directly (verified live 2026-12-28).

   A link is only built from an identifier the feed row actually
   carries: callsign-keyed trackers need a callsign, ADS-B Exchange
   needs the ICAO24 hex. A missing identifier means NO link — never
   a URL with an empty or invented key in it.
   ═══════════════════════════════════════════════════════════════ */

export interface TrackerLink {
  label: string;
  href: string;
}

export interface TrackerLinkInput {
  icao24?: string | null;
  callsign?: string | null;
}

/** Callsigns arrive padded and spaced ("AAL100 "); the trackers key
 *  on the compact form the map popup already uses. */
export function compactCallsign(callsign?: string | null): string {
  return (callsign || '').replace(/\s+/g, '').trim();
}

export function trackerLinks({ icao24, callsign }: TrackerLinkInput): TrackerLink[] {
  const cs = compactCallsign(callsign);
  const hex = (icao24 || '').trim().toLowerCase();
  const links: TrackerLink[] = [];
  if (cs) {
    links.push({
      label: 'FLIGHTAWARE',
      href: `https://www.flightaware.com/live/flight/${encodeURIComponent(cs)}`,
    });
  }
  if (hex) {
    links.push({
      label: 'ADS-B EXCHANGE',
      href: `https://globe.adsbexchange.com/?icao=${encodeURIComponent(hex)}`,
    });
  }
  if (cs) {
    links.push({
      label: 'RADARBOX',
      href: `https://www.radarbox.com/data/flights/${encodeURIComponent(cs)}`,
    });
    links.push({
      label: 'FLIGHTRADAR24',
      href: `https://www.flightradar24.com/data/flights/${encodeURIComponent(cs)}`,
    });
  }
  return links;
}
