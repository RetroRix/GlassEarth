'use client';

import { useEffect, useState } from 'react';
import { MapPin, SatelliteDish, X } from 'lucide-react';
import {
  formatRange, formatRate, formatRtlt,
  type DsnComplex, type DsnDish, type DsnSnapshot,
} from '@/lib/dsn';
import DataAge from '@/components/DataAge';

/**
 * OSIRIS — the Deep Space Network panel: the three DSN complexes and
 * every dish's live contact, from NASA's DSN Now feed via /api/dsn.
 *
 * Honesty: everything here is the feed's own report — dish activity
 * descriptions verbatim, ranges and light times only when the feed
 * publishes them, and a dish with no reported contact reads as
 * exactly that. If the feed is unreachable the panel says so plainly
 * and shows nothing invented in its place.
 */

interface DsnBody { snapshot: DsnSnapshot; generatedAt: string }

function DishCard({ dish }: { dish: DsnDish }) {
  // Group this dish's signals under the spacecraft they belong to.
  const codes: string[] = [];
  for (const t of dish.targets) if (!codes.includes(t.code)) codes.push(t.code);
  for (const s of dish.signals) if (!codes.includes(s.targetCode)) codes.push(s.targetCode);

  return (
    <div className="border-b border-white/10 px-3 py-2.5" data-testid="dsn-dish">
      <div className="flex items-baseline gap-2">
        <span className="font-mono text-[12px] font-bold text-white">{dish.id}</span>
        {dish.activity && (
          <span className="truncate font-mono text-[9.5px] uppercase tracking-wider text-white/40">{dish.activity}</span>
        )}
        {dish.azimuthDeg !== null && dish.elevationDeg !== null && (
          <span className="ml-auto shrink-0 font-mono text-[9.5px] tabular-nums text-white/35">
            AZ {Math.round(dish.azimuthDeg)}° · EL {Math.round(dish.elevationDeg)}°
          </span>
        )}
      </div>
      {codes.length === 0 ? (
        <div className="mt-1 font-mono text-[10.5px] text-white/40">No spacecraft contact reported.</div>
      ) : (
        codes.map((code) => {
          const target = dish.targets.find((t) => t.code === code);
          const sigs = dish.signals.filter((s) => s.targetCode === code);
          const range = formatRange(target?.rangeKm ?? null);
          const rtlt = formatRtlt(target?.rtltSec ?? null);
          return (
            <div key={code} className="mt-1.5">
              <div className="font-mono text-[11.5px] text-[#D1C4E9]">
                {target?.name ?? code}
                {target && target.name !== code && <span className="ml-1.5 text-[9.5px] text-white/35">{code}</span>}
              </div>
              <div className="mt-0.5 flex flex-wrap gap-1">
                {sigs.map((s, i) => (
                  <span key={i} className="rounded border border-white/15 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wider text-white/70">
                    {s.direction === 'up' ? '↑ Up' : '↓ Down'} · {s.band}-band
                    {formatRate(s.dataRateBps) ? ` · ${formatRate(s.dataRateBps)}` : ''}
                    {!s.active ? ' · inactive' : ''}
                  </span>
                ))}
                {range && (
                  <span className="rounded border border-white/15 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wider text-white/70">
                    Range {range}
                  </span>
                )}
                {rtlt && (
                  <span className="rounded border border-white/15 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wider text-white/70">
                    RTLT {rtlt}
                  </span>
                )}
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}

function ComplexSection({ complex, onLocate }: {
  complex: DsnComplex;
  onLocate: (lat: number, lng: number, zoom: number) => void;
}) {
  return (
    <div>
      <div className="flex items-center gap-2 px-3 pb-0.5 pt-3.5">
        <span className="font-mono text-[10px] font-bold uppercase tracking-[0.2em] text-[#B388FF]">
          {complex.name}
        </span>
        <span className="truncate font-mono text-[9px] uppercase tracking-wider text-white/35">{complex.place}</span>
        <button
          onClick={() => onLocate(complex.lat, complex.lng, 6)}
          className="ml-auto shrink-0 rounded p-1 text-white/50 transition-colors hover:bg-white/10 hover:text-white"
          aria-label={`Fly to the ${complex.name} complex`}
          title={`Fly to ${complex.name}`}
        >
          <MapPin className="h-3.5 w-3.5" />
        </button>
      </div>
      {complex.dishes.map((d) => <DishCard key={d.id} dish={d} />)}
    </div>
  );
}

export default function DsnPanel({ onClose, onLocate }: {
  onClose: () => void;
  onLocate: (lat: number, lng: number, zoom: number) => void;
}) {
  const [snapshot, setSnapshot] = useState<DsnSnapshot | null>(null);
  const [generatedAt, setGeneratedAt] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const load = () => fetch('/api/dsn')
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((body: DsnBody) => {
        if (cancelled) return;
        if (body?.snapshot) {
          setSnapshot(body.snapshot); setFailed(false);
          const gen = Date.parse(body?.generatedAt ?? '');
          setGeneratedAt(Number.isFinite(gen) ? gen : null);
        }
      })
      .catch(() => { if (!cancelled) setFailed(true); });
    load();
    const iv = setInterval(load, 60_000);
    return () => { cancelled = true; clearInterval(iv); };
  }, []);

  return (
    <div className="fixed bottom-0 right-0 top-0 z-[940] flex w-[min(430px,100vw)] flex-col border-l border-white/10 bg-[#0a0a0a]/[0.98] shadow-2xl" data-testid="dsn-panel">
      <div className="flex items-center gap-2 border-b border-white/10 px-3 py-2.5">
        <SatelliteDish className="h-4 w-4 text-[#B388FF]" />
        <span className="font-mono text-[12px] font-bold tracking-[0.25em] text-white">DEEP SPACE NETWORK</span>
        <span className="hidden font-mono text-[8px] uppercase tracking-wider text-white/35 md:block">NASA DSN Now · live</span>
        <button onClick={onClose} className="ml-auto rounded p-1 text-white/50 transition-colors hover:bg-white/10 hover:text-white" aria-label="Close Deep Space Network panel">
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {snapshot === null && !failed && (
          <div className="px-3 py-6 font-mono text-[11px] text-white/40">Contacting the Deep Space Network…</div>
        )}
        {failed && snapshot === null && (
          <div className="px-3 py-6 font-mono text-[11px] leading-relaxed text-white/40">
            The DSN status feed is unreachable right now — NASA&apos;s eyes.nasa.gov feed did not answer.
            Nothing is estimated in its place; try again shortly.
          </div>
        )}
        {snapshot?.complexes.map((c) => (
          <ComplexSection key={c.id} complex={c} onLocate={onLocate} />
        ))}
        <div className="px-3 py-3 font-mono text-[9px] leading-relaxed text-white/30">
          Live from NASA&apos;s DSN Now feed (eyes.nasa.gov). Dish activities, contacts, ranges and
          round-trip light times are shown only when the feed reports them — a dish with no contact
          listed is reported as such, never assumed idle or busy.
          <div className="mt-1.5"><DataAge label="DSN data" fetchedAt={generatedAt} feed="dsn" /></div>
        </div>
      </div>
    </div>
  );
}
