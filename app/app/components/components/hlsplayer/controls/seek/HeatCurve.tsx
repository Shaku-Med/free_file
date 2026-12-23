import { useMemo } from 'react';
import type { MostReplayed } from '../../hooks/useMostReplayed';
import { cn } from '~/lib/utils';

export const HEAT_CURVE_HEIGHT = 28;

/** How far from the peak, in slices, still counts as pointing at it. */
const PEAK_REACH = 2;

export function isNearPeak(heat: MostReplayed | null, time: number | null, duration: number): boolean {
  if (heat?.peak == null || time == null || duration <= 0) return false;
  return Math.abs((time / duration) * heat.curve.length - (heat.peak + 0.5)) <= PEAK_REACH;
}

/** Joins the midpoints of neighbouring values with curves, so the line never overshoots. */
function areaPath(curve: number[]): string {
  const x = (i: number) => ((i + 0.5) / curve.length) * 100;
  const y = (i: number) => 100 - curve[i];
  let path = `M0,100 L0,${y(0)} L${x(0)},${y(0)}`;
  for (let i = 1; i < curve.length; i++) {
    path += ` Q${x(i - 1)},${y(i - 1)} ${(x(i - 1) + x(i)) / 2},${(y(i - 1) + y(i)) / 2}`;
  }
  const last = curve.length - 1;
  return `${path} L${x(last)},${y(last)} L100,${y(last)} L100,100 Z`;
}

/** Stands on top of the rail or waveform. White like the player's other controls, which sit on video in both themes. */
export default function HeatCurve({ curve, visible }: { curve: number[]; visible: boolean }) {
  const path = useMemo(() => areaPath(curve), [curve]);
  return (
    <svg
      aria-hidden
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
      className={cn(
        'pointer-events-none absolute inset-x-0 bottom-full w-full fill-white/50 drop-shadow-sm transition-opacity duration-150',
        visible ? 'opacity-100' : 'opacity-0',
      )}
      style={{ height: HEAT_CURVE_HEIGHT }}
    >
      <path d={path} />
    </svg>
  );
}
