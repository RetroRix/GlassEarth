import { describe, it, expect } from 'vitest';
import {
  parseDsn, dsnToGeoJson, activeDishes, complexTargets, popupContacts,
  formatRate, formatRange, formatRtlt, spacecraftName,
} from './dsn';

/* A trimmed fixture in the exact shape of NASA's live DSN Now JSON
   (captured 2026-12-28): numbers mixed with "NaN" strings, -1-style
   sentinels absent here but covered below, dishes keyed by number. */
const RAW = {
  time: 1798479674,
  dishes: {
    '14': {
      az: 'NaN', el: 'NaN', ws: 'NaN', sigs: [], tgts: {},
      act: '20KW XMTR RPL', desc: 'Engineering Upgrades', user: 'DSN',
    },
    '24': {
      az: 132, el: 41, ws: 0,
      sigs: [
        { active: true, band: 'X', dir: 'down', pwr: -121, rate: 6000000, tgt: 'VGR1', uid: '1' },
      ],
      tgts: { VGR1: { rng: 25400000000, rtlt: 169600 } },
      act: 'TRK', desc: 'Spacecraft Telemetry, Tracking, and Command', user: 'VGR1',
    },
    '35': {
      az: 14, el: 43, ws: 0,
      sigs: [
        { active: false, band: 'X', dir: 'down', pwr: -480, rate: 3000000, tgt: 'MRO', uid: '5' },
        { active: true, band: 'X', dir: 'up', pwr: 18, tgt: 'MSL', uid: '35' },
        { active: false, band: 'X', dir: 'down', pwr: -480, rate: 0, tgt: 'MSL', uid: '6' },
      ],
      tgts: { MRO: { rng: 'NaN', rtlt: 'NaN' }, MSL: { rng: 'NaN', rtlt: 'NaN' } },
      act: 'MD11', desc: 'Spacecraft Telemetry, Tracking, and Command', user: 'MRO',
    },
    '54': {
      az: 'NaN', el: 'NaN', ws: 'NaN', sigs: [], tgts: {},
      act: '', desc: 'Maintenance', user: 'DSN',
    },
  },
};

describe('parseDsn', () => {
  it('groups dishes under their complexes', () => {
    const snap = parseDsn(RAW)!;
    expect(snap.timeMs).toBe(1798479674000);
    const byId = Object.fromEntries(snap.complexes.map((c) => [c.id, c]));
    expect(byId.goldstone.dishes.map((d) => d.id)).toEqual(['DSS14', 'DSS24']);
    expect(byId.madrid.dishes.map((d) => d.id)).toEqual(['DSS54']);
    expect(byId.canberra.dishes.map((d) => d.id)).toEqual(['DSS35']);
  });

  it('turns "NaN" strings into null, never 0', () => {
    const snap = parseDsn(RAW)!;
    const dss14 = snap.complexes[0].dishes[0];
    expect(dss14.azimuthDeg).toBeNull();
    expect(dss14.elevationDeg).toBeNull();
    const dss35 = snap.complexes[2].dishes[0];
    expect(dss35.targets[0].rangeKm).toBeNull();
    expect(dss35.targets[0].rtltSec).toBeNull();
  });

  it('keeps real range / RTLT and expands known spacecraft codes', () => {
    const snap = parseDsn(RAW)!;
    const vgr = snap.complexes[0].dishes[1].targets[0];
    expect(vgr.code).toBe('VGR1');
    expect(vgr.name).toBe('Voyager 1');
    expect(vgr.rangeKm).toBe(25400000000);
    expect(vgr.rtltSec).toBe(169600);
  });

  it('treats the -1 / 0 sentinels as not reported', () => {
    const raw = structuredClone(RAW) as typeof RAW;
    (raw.dishes['24'].tgts.VGR1 as { rng: unknown }).rng = -1;
    (raw.dishes['24'].tgts.VGR1 as { rtlt: unknown }).rtlt = 0;
    const vgr = parseDsn(raw)!.complexes[0].dishes[1].targets[0];
    expect(vgr.rangeKm).toBeNull();
    expect(vgr.rtltSec).toBeNull();
  });

  it('drops a zero data rate to null (not reported)', () => {
    const snap = parseDsn(RAW)!;
    const mslDown = snap.complexes[2].dishes[0].signals.find((s) => s.targetCode === 'MSL' && s.direction === 'down')!;
    expect(mslDown.dataRateBps).toBeNull();
    const mroDown = snap.complexes[2].dishes[0].signals.find((s) => s.targetCode === 'MRO')!;
    expect(mroDown.dataRateBps).toBe(3000000);
  });

  it('refuses payloads that are not the DSN feed', () => {
    expect(parseDsn(null)).toBeNull();
    expect(parseDsn({})).toBeNull();
    expect(parseDsn({ time: 1, dishes: {} })).toBeNull();
    expect(parseDsn({ dishes: RAW.dishes })).toBeNull();
  });
});

describe('derived views', () => {
  it('counts active dishes and distinct targets per complex', () => {
    const snap = parseDsn(RAW)!;
    expect(activeDishes(snap.complexes[0]).map((d) => d.id)).toEqual(['DSS24']);
    expect(complexTargets(snap.complexes[2]).map((t) => t.code)).toEqual(['MRO', 'MSL']);
  });

  it('builds popup contacts with direction arrows from the signals', () => {
    const snap = parseDsn(RAW)!;
    const contacts = popupContacts(snap.complexes[2]);
    expect(contacts).toEqual([
      { dish: 'DSS35', target: 'MRO', name: 'Mars Reconnaissance Orbiter', dirs: '↓' },
      { dish: 'DSS35', target: 'MSL', name: 'Curiosity rover (MSL)', dirs: '↑↓' },
    ]);
  });

  it('emits exactly three GeoJSON features at the published complex locations', () => {
    const fc = dsnToGeoJson(parseDsn(RAW)!);
    expect(fc.features).toHaveLength(3);
    const gold = fc.features[0];
    expect(gold.geometry).toEqual({ type: 'Point', coordinates: [-116.89, 35.4267] });
    expect(gold.properties).toMatchObject({ name: 'Goldstone', dishCount: 2, activeCount: 1, targetCount: 1 });
  });
});

describe('formatting', () => {
  it('formats rates in bps / kbps / Mbps', () => {
    expect(formatRate(null)).toBe('');
    expect(formatRate(0)).toBe('');
    expect(formatRate(160)).toBe('160 bps');
    expect(formatRate(87650)).toBe('87.65 kbps');
    expect(formatRate(3000000)).toBe('3 Mbps');
    expect(formatRate(6000000)).toBe('6 Mbps');
  });

  it('formats range with thousands separators', () => {
    expect(formatRange(null)).toBe('');
    expect(formatRange(384400)).toBe('384,400 km');
  });

  it('formats round-trip light time by size', () => {
    expect(formatRtlt(null)).toBe('');
    expect(formatRtlt(2.6)).toBe('3 s');
    expect(formatRtlt(1092)).toBe('18 min 12 s');
    expect(formatRtlt(169600)).toBe('47 h 6 min');
  });

  it('passes unknown spacecraft codes through untouched', () => {
    expect(spacecraftName('ZZ99')).toBe('ZZ99');
    expect(spacecraftName('CAPS')).toBe('CAPSTONE');
  });
});
