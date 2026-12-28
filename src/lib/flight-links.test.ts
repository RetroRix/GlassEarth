import { describe, it, expect } from 'vitest';
import { trackerLinks, compactCallsign } from './flight-links';

describe('compactCallsign', () => {
  it('strips padding and internal spaces', () => {
    expect(compactCallsign(' AAL100 ')).toBe('AAL100');
    expect(compactCallsign('BAW 249')).toBe('BAW249');
  });

  it('treats missing callsigns as empty', () => {
    expect(compactCallsign(null)).toBe('');
    expect(compactCallsign(undefined)).toBe('');
    expect(compactCallsign('   ')).toBe('');
  });
});

describe('trackerLinks', () => {
  it('builds all four links from a full feed row', () => {
    const links = trackerLinks({ icao24: 'A0E250', callsign: 'AAL100' });
    expect(links).toEqual([
      { label: 'FLIGHTAWARE', href: 'https://www.flightaware.com/live/flight/AAL100' },
      { label: 'ADS-B EXCHANGE', href: 'https://globe.adsbexchange.com/?icao=a0e250' },
      { label: 'RADARBOX', href: 'https://www.radarbox.com/data/flights/AAL100' },
      { label: 'FLIGHTRADAR24', href: 'https://www.flightradar24.com/data/flights/AAL100' },
    ]);
  });

  it('uses the compact callsign in the URLs', () => {
    const links = trackerLinks({ icao24: 'abc123', callsign: 'DLH 2A ' });
    expect(links[0].href).toContain('/DLH2A');
    expect(links[2].href).toContain('/DLH2A');
  });

  it('offers only ADS-B Exchange when the row has no callsign', () => {
    const links = trackerLinks({ icao24: 'ae1234', callsign: '' });
    expect(links).toEqual([
      { label: 'ADS-B EXCHANGE', href: 'https://globe.adsbexchange.com/?icao=ae1234' },
    ]);
  });

  it('offers the callsign trackers when the row has no hex', () => {
    const links = trackerLinks({ icao24: null, callsign: 'UAL900' });
    expect(links.map((l) => l.label)).toEqual(['FLIGHTAWARE', 'RADARBOX', 'FLIGHTRADAR24']);
  });

  it('builds nothing when the row carries neither identifier', () => {
    expect(trackerLinks({ icao24: '', callsign: null })).toEqual([]);
    expect(trackerLinks({})).toEqual([]);
  });
});
