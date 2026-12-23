import { useEffect, useRef, useState } from 'react';

export type MostReplayed = { curve: number[]; peak: number | null };

/** Below this a slice is shorter than one sample, so the curve would be noise. */
const MIN_DURATION_SECONDS = 60;

/** The file's replay curve, asked for the first time `wanted` turns true and never again. */
export function useMostReplayed(
  fileId: string | null | undefined,
  duration: number,
  wanted: boolean,
): MostReplayed | null {
  const [loaded, setLoaded] = useState<{ fileId: string; heat: MostReplayed } | null>(null);
  const requestedFor = useRef<string | null>(null);
  const shouldLoad = wanted && duration >= MIN_DURATION_SECONDS;

  useEffect(() => {
    if (!fileId || !shouldLoad || requestedFor.current === fileId) return;
    requestedFor.current = fileId;

    fetch(`/api/views/most-replayed?${new URLSearchParams({ fileId })}`, { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { curve?: number[] | null; peak?: number | null } | null) => {
        if (!Array.isArray(data?.curve) || data.curve.length < 2) return;
        setLoaded({ fileId, heat: { curve: data.curve, peak: data.peak ?? null } });
      })
      .catch(() => {});
  }, [fileId, shouldLoad]);

  return loaded && loaded.fileId === fileId ? loaded.heat : null;
}
