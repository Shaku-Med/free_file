import db from "~/lib/Database/supabase";
import { SOUND_LABEL_RE } from "~/lib/music/sound";

/**
 * Record taste signals from a file onto a user's profile: bump their affinity
 * for the file's categories and its upload region, and for music, its genres
 * and genre families (files.metadata.sound). Positive delta for likes and long
 * watches, negative for "not interested". Best-effort, never throws, and
 * fire-and-forget at the call sites. Reads the user_taste RPCs added in the
 * user_taste migration, so it no-ops until that has been run.
 */

type TasteBump = { dimension: "genre" | "genre_family"; value: string; weight: number };

// Per watch time report, which already caps how fast time can grow.
const LISTEN_MAX_SECONDS = 600;
// Three minutes of listening counts about half as much as a like.
const LISTEN_WEIGHT_PER_SECOND = 0.5 / 180;

// The song's own genres, best first, when it was identified and they agree
// with what was heard; otherwise the listener's own subgenre guesses.
const EXACT_GENRE_WEIGHTS = [1, 0.7, 0.5];

function soundTaste(raw: unknown): TasteBump[] {
  if (!raw || typeof raw !== "object") return [];
  const s = raw as { exact_genres?: unknown; genres?: unknown; families?: unknown };
  const label = (v: unknown): v is string => typeof v === "string" && SOUND_LABEL_RE.test(v);
  const scored = (list: unknown) =>
    (Array.isArray(list) ? list : []).filter(
      (o): o is { name: string; score: number } =>
        !!o && label(o.name) && typeof o.score === "number" && o.score > 0 && o.score <= 1,
    );

  const bumps: TasteBump[] = [];
  const exact = Array.isArray(s.exact_genres) ? s.exact_genres.filter(label) : [];
  exact.slice(0, EXACT_GENRE_WEIGHTS.length).forEach((value, i) => {
    bumps.push({ dimension: "genre", value, weight: EXACT_GENRE_WEIGHTS[i] });
  });
  if (exact.length === 0) {
    for (const g of scored(s.genres).slice(0, 2)) bumps.push({ dimension: "genre", value: g.name, weight: g.score });
  }
  for (const f of scored(s.families).slice(0, 3)) {
    bumps.push({ dimension: "genre_family", value: f.name, weight: f.score });
  }
  return bumps;
}

function bumpCall(userId: string, dimension: string, value: unknown, delta: number): Promise<unknown> | null {
  if (typeof value !== "string" || !Number.isFinite(delta) || delta === 0) return null;
  const v = value.trim();
  if (!v) return null;
  return Promise.resolve(
    db!.rpc("bump_user_taste", {
      p_user_id: userId,
      p_dimension: dimension,
      p_value: v,
      p_delta: delta,
    }),
  );
}

function soundCalls(userId: string, bumps: TasteBump[], delta: number): Promise<unknown>[] {
  return bumps
    .map((b) => bumpCall(userId, b.dimension, b.value, delta * b.weight))
    .filter((p): p is Promise<unknown> => p !== null);
}

export async function recordFileTaste(userId: string, fileId: string, delta: number): Promise<void> {
  if (!userId || !fileId || !db || !delta) return;
  try {
    const { data: f, error } = await db
      .from("files")
      .select("categories, upload_country, sound:metadata->sound")
      .eq("id", fileId)
      .maybeSingle();
    if (error || !f) return;
    const row = f as { categories?: unknown; upload_country?: unknown; sound?: unknown };

    const calls: Promise<unknown>[] = [];
    const push = (p: Promise<unknown> | null) => p && calls.push(p);
    if (Array.isArray(row.categories)) {
      for (const c of row.categories) push(bumpCall(userId, "category", c, delta));
    }
    push(bumpCall(userId, "region", row.upload_country, delta));
    calls.push(...soundCalls(userId, soundTaste(row.sound), delta));

    if (calls.length > 0) await Promise.allSettled(calls);
  } catch {
    // taste is optional signal; swallow
  }
}

// Watch time arrives in short reports, many per track, so the file's genre is
// remembered for a while instead of read again for every one.
const SOUND_CACHE_TTL_MS = 10 * 60 * 1000;
const SOUND_CACHE_MAX = 1000;
const soundCache = new Map<string, { sound: TasteBump[]; at: number }>();

async function cachedSound(fileId: string): Promise<TasteBump[]> {
  const hit = soundCache.get(fileId);
  if (hit && Date.now() - hit.at < SOUND_CACHE_TTL_MS) return hit.sound;
  const { data, error } = await db!
    .from("files")
    .select("sound:metadata->sound")
    .eq("id", fileId)
    .maybeSingle();
  if (error) return [];
  const sound = soundTaste((data as { sound?: unknown } | null)?.sound);
  if (soundCache.size >= SOUND_CACHE_MAX) {
    const oldest = soundCache.keys().next().value;
    if (oldest !== undefined) soundCache.delete(oldest);
  }
  soundCache.set(fileId, { sound, at: Date.now() });
  return sound;
}

/** Listening to music builds genre taste in proportion to the new time spent. */
export async function recordListenTaste(userId: string, fileId: string, seconds: number): Promise<void> {
  if (!userId || !fileId || !db || !Number.isFinite(seconds) || seconds <= 0) return;
  try {
    const sound = await cachedSound(fileId);
    if (sound.length === 0) return;
    const delta = Math.min(seconds, LISTEN_MAX_SECONDS) * LISTEN_WEIGHT_PER_SECOND;
    const calls = soundCalls(userId, sound, delta);
    if (calls.length > 0) await Promise.allSettled(calls);
  } catch {
    // taste is optional signal; swallow
  }
}
