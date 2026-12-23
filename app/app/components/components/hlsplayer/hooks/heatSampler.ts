/** Mirrors playback_heat_buckets() in SQL. Changing one without the other invalidates stored curves. */
const HEAT_BUCKETS = 100;
/** Smaller backward steps are decoder jitter, not a rewind. */
const REWIND_SECONDS = 1;

type HeatReport = { heat: number[]; replayed?: number[] };

const toPairs = (counts: Map<number, number>) => [...counts].flat();

const addTick = (counts: Map<number, number>, slice: number) =>
  counts.set(slice, (counts.get(slice) ?? 0) + 1);

/**
 * Counts which slice of the video the playhead is in on each tick, and whether
 * the viewer had already been through that slice before rewinding.
 */
export function createHeatSampler() {
  let watched = new Map<number, number>();
  let replayed = new Map<number, number>();
  const firstPass = new Map<number, number>();
  let pass = 0;
  let lastTime = 0;

  return {
    sample(currentTime: number, duration: number) {
      // Live streams have no finite duration and get no curve.
      if (!Number.isFinite(duration) || !Number.isFinite(currentTime)) return;
      if (currentTime < 0 || currentTime >= duration) return;

      if (currentTime < lastTime - REWIND_SECONDS) pass += 1;
      lastTime = currentTime;

      const slice = Math.floor((currentTime / duration) * HEAT_BUCKETS);
      if (!firstPass.has(slice)) firstPass.set(slice, pass);
      addTick(watched, slice);
      if (firstPass.get(slice) !== pass) addTick(replayed, slice);
    },

    isEmpty: () => watched.size === 0,

    /** Hands over what was counted since the last call and starts again from zero. */
    take(): HeatReport | null {
      if (watched.size === 0) return null;
      const report: HeatReport = { heat: toPairs(watched) };
      if (replayed.size > 0) report.replayed = toPairs(replayed);
      watched = new Map();
      replayed = new Map();
      return report;
    },
  };
}
