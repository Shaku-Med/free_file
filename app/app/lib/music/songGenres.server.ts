import db from "~/lib/Database/supabase";
import { isValidUUID } from "~/lib/Security/inputValidation";
import { SOUND_LABEL_RE } from "./sound";
import { parseSongGenres } from "./sound.server";

/**
 * MusicBrainz genres for songs AcoustID identified, looked up the first time a
 * song needs them and kept on acoustid_recordings.genres (null until then), so
 * songs identified long ago get them too. Voters tag few songs and sometimes
 * wrongly, so only the ones StemsAPI's listener agrees with reach a file.
 */

const MBID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const USER_AGENT = "Memories-Genres/1.0 (https://github.com; genre lookup)";
const MAX_BYTES = 512 * 1024;
const MAX_GENRES = 8;
// MusicBrainz allows a request a second. GoUpload gives these webhooks 15
// seconds, so a lookup that would wait longer is skipped and tried again the
// next time the song comes up.
const SPACING_MS = 1100;
const MAX_WAIT_MS = 4000;
const TIMEOUT_MS = 6000;

let nextSlot = 0;

async function takeTurn(): Promise<boolean> {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  if (at - now > MAX_WAIT_MS) return false;
  nextSlot = at + SPACING_MS;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
  return true;
}

type Voted = { name?: unknown; count?: unknown };

/** Best first. The recording's own votes count double, a featured artist's half. */
export function rankGenres(data: unknown): string[] {
  if (!data || typeof data !== "object") return [];
  const scores = new Map<string, number>();
  const add = (genres: unknown, weight: number) => {
    if (!Array.isArray(genres)) return;
    for (const g of genres as (Voted | null)[]) {
      const name = typeof g?.name === "string" ? g.name.trim().toLowerCase() : "";
      const count = g?.count;
      if (!SOUND_LABEL_RE.test(name) || typeof count !== "number" || !Number.isInteger(count) || count < 1) continue;
      scores.set(name, (scores.get(name) ?? 0) + Math.min(count, 10) * weight);
    }
  };
  const d = data as { genres?: unknown; "artist-credit"?: unknown };
  add(d.genres, 2);
  const credits = Array.isArray(d["artist-credit"]) ? d["artist-credit"] : [];
  credits.forEach((c, i) => add((c as { artist?: { genres?: unknown } } | null)?.artist?.genres, i === 0 ? 1 : 0.5));
  return [...scores]
    .filter(([, score]) => score >= 1)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_GENRES)
    .map(([name]) => name);
}

async function lookUp(mbid: string): Promise<string[] | null> {
  if (!(await takeTurn())) return null;
  try {
    const res = await fetch(`https://musicbrainz.org/ws/2/recording/${mbid}?inc=genres+artists&fmt=json`, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    if (Number(res.headers.get("content-length") ?? "0") > MAX_BYTES) return null;
    const text = await res.text();
    if (text.length > MAX_BYTES) return null;
    return rankGenres(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * The song's genres, looked up on first use. [] when there is no song,
 * MusicBrainz didn't answer, or the genres column hasn't been added yet.
 */
export async function songGenresFor(recordingId: unknown): Promise<string[]> {
  if (!db || typeof recordingId !== "string" || !isValidUUID(recordingId)) return [];
  const { data, error } = await db
    .from("acoustid_recordings")
    .select("recording_mbid, genres")
    .eq("id", recordingId)
    .maybeSingle();
  if (error || !data) return [];
  const row = data as { recording_mbid?: unknown; genres?: unknown };
  if (row.genres !== null && row.genres !== undefined) return parseSongGenres(row.genres) ?? [];

  const mbid = typeof row.recording_mbid === "string" ? row.recording_mbid.trim().toLowerCase() : "";
  if (!MBID_RE.test(mbid)) return [];
  const genres = await lookUp(mbid);
  if (!genres) return [];
  const { error: saveErr } = await db.from("acoustid_recordings").update({ genres }).eq("id", recordingId);
  if (saveErr) console.warn("[song-genres] save:", saveErr.message ?? saveErr);
  return genres;
}
