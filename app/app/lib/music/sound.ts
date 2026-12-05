/**
 * What StemsAPI's listener heard in a track, as stored under
 * files.metadata.sound. The stored record keeps the scores; viewers only ever
 * get the style line and the sentence (soundForClient). exact_genres are the
 * MusicBrainz genres of the identified song that the listener agrees with.
 */

export type ScoredLabel = { name: string; score: number };
export type GenreLabel = ScoredLabel & { family: string };

export type StoredSound = {
  v: 2;
  genres: GenreLabel[];
  families: ScoredLabel[];
  moods: ScoredLabel[];
  instruments: string[];
  vocals: string;
  bpm: number | null;
  tags: string;
  description: string;
  exact_genres?: string[];
  analyzed_at: string;
  /** Categories this record added to the file, so a newer one can replace them. */
  added_categories: string[];
};

export type ClientSound = { tags: string[]; description: string };

export const SOUND_LABEL_RE = /^[a-z0-9&' -]{1,40}$/;
export const MAX_EXACT_GENRES = 3;
const MAX_TAGS = 10;
const MAX_TEXT = 300;
const PRINTABLE_RE = /^[\x20-\x7e]+$/;

const UPPER_WORDS: Record<string, string> = { "r&b": "R&B", edm: "EDM", opm: "OPM", uk: "UK", bpm: "BPM" };

/** "hip hop" → "Hip Hop", "r&b and soul" → "R&B and Soul", "k-pop" → "K-Pop". */
export function displayLabel(label: string): string {
  return label
    .split(" ")
    .map((word, i) => {
      if (UPPER_WORDS[word]) return UPPER_WORDS[word];
      if (i > 0 && word === "and") return word;
      return word.replace(/(^|-)([a-z])/g, (_, dash: string, c: string) => dash + c.toUpperCase());
    })
    .join(" ");
}

export function soundForClient(raw: unknown): ClientSound | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  if (typeof s.tags !== "string" || typeof s.description !== "string") return null;
  if (s.description.length > MAX_TEXT || !PRINTABLE_RE.test(s.description)) return null;
  const exact = Array.isArray(s.exact_genres)
    ? s.exact_genres.filter((g): g is string => typeof g === "string" && SOUND_LABEL_RE.test(g)).slice(0, MAX_EXACT_GENRES)
    : [];
  // "contemporary r&b" already says "r&b".
  const covered = (t: string) => exact.some((g) => g === t || g.endsWith(` ${t}`));
  const heard = s.tags
    .split(",")
    .map((t) => t.trim())
    .filter((t) => SOUND_LABEL_RE.test(t) && !covered(t));
  const tags = [...exact, ...heard].slice(0, MAX_TAGS);
  if (tags.length === 0) return null;
  return { tags, description: s.description };
}

/** The client side of soundForClient: what arrived in metadata.sound, if usable. */
export function readClientSound(raw: unknown): ClientSound | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  if (!Array.isArray(s.tags) || typeof s.description !== "string") return null;
  const tags = s.tags.filter((t): t is string => typeof t === "string" && SOUND_LABEL_RE.test(t)).slice(0, MAX_TAGS);
  return tags.length > 0 ? { tags, description: s.description.slice(0, MAX_TEXT) } : null;
}

/** For a sentence: "r&b and soul" → "R&B and soul". */
export function spokenLabel(label: string): string {
  return label
    .split(" ")
    .map((word) => UPPER_WORDS[word] ?? word)
    .join(" ");
}

/** "112 bpm" → "112 BPM", "contemporary r&b" → "Contemporary R&B". */
export function displayTag(tag: string): string {
  const bpm = /^(\d{2,3}) bpm$/.exec(tag);
  if (bpm) return `${bpm[1]} BPM`;
  const spoken = spokenLabel(tag);
  return spoken.charAt(0).toUpperCase() + spoken.slice(1);
}
