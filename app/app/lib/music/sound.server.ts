import {
  displayLabel,
  MAX_EXACT_GENRES,
  SOUND_LABEL_RE,
  type GenreLabel,
  type ScoredLabel,
  type StoredSound,
} from "./sound";

// A guess this sure (or surer) is worth a category, which feeds search, the
// Mix generator and feed interest. Below it the tags still describe the track.
const GENRE_CATEGORY_MIN = 0.3;
const FAMILY_CATEGORY_MIN = 0.4;
const PRINTABLE_RE = /^[\x20-\x7e]{1,300}$/;

const isScore = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
const isLabel = (v: unknown): v is string => typeof v === "string" && SOUND_LABEL_RE.test(v);

function scoredList(raw: unknown, min: number, max: number): ScoredLabel[] | null {
  if (!Array.isArray(raw) || raw.length < min || raw.length > max) return null;
  const out: ScoredLabel[] = [];
  for (const item of raw) {
    const o = item as Record<string, unknown> | null;
    if (!o || !isLabel(o.name) || !isScore(o.score)) return null;
    out.push({ name: o.name, score: o.score });
  }
  return out;
}

/** The webhook's `music` object, held to the same shape GoUpload checks. */
export function parseSoundPayload(raw: unknown): Omit<StoredSound, "analyzed_at" | "added_categories"> | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  if (m.version !== 2 || m.is_music !== true) return null;

  if (!Array.isArray(m.genres) || m.genres.length > 2) return null;
  const genres: GenreLabel[] = [];
  for (const item of m.genres) {
    const g = item as Record<string, unknown> | null;
    if (!g || !isLabel(g.name) || !isLabel(g.family) || !isScore(g.score)) return null;
    genres.push({ name: g.name, family: g.family, score: g.score });
  }
  const families = scoredList(m.families, 1, 3);
  const moods = scoredList(m.moods, 0, 2);
  if (!families || !moods) return null;

  if (!Array.isArray(m.instruments) || m.instruments.length > 3 || !m.instruments.every(isLabel)) return null;
  if (!isLabel(m.vocals)) return null;
  const bpm = m.bpm === null || m.bpm === undefined ? null : m.bpm;
  if (bpm !== null && !(Number.isInteger(bpm) && (bpm as number) >= 40 && (bpm as number) <= 250)) return null;
  if (typeof m.tags !== "string" || !PRINTABLE_RE.test(m.tags)) return null;
  if (typeof m.description !== "string" || !PRINTABLE_RE.test(m.description)) return null;

  return {
    v: 2,
    genres,
    families,
    moods,
    instruments: m.instruments as string[],
    vocals: m.vocals,
    bpm: bpm as number | null,
    tags: m.tags,
    description: m.description,
  };
}

/**
 * The categories a confident description earns, as the app displays them. An
 * exact genre already has two sources agreeing, so it needs no score.
 */
export function categoriesFor(sound: Pick<StoredSound, "genres" | "families" | "exact_genres">): string[] {
  const out: string[] = [];
  const exact = sound.exact_genres ?? [];
  for (const g of exact.slice(0, 2)) out.push(displayLabel(g));
  const genre = sound.genres[0];
  if (exact.length === 0 && genre && genre.score >= GENRE_CATEGORY_MIN) out.push(displayLabel(genre.name));
  const family = sound.families[0];
  if (family && family.score >= FAMILY_CATEGORY_MIN) out.push(displayLabel(family.name));
  return out;
}

const MAX_SONG_GENRES = 8;

/** A stored song genre list, or null if it isn't one. */
export function parseSongGenres(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_SONG_GENRES) return null;
  const out: string[] = [];
  for (const g of raw) {
    if (!isLabel(g)) return null;
    if (!out.includes(g)) out.push(g);
  }
  return out;
}

// Which of the listener's families a MusicBrainz genre belongs to. A genre can
// sit in more than one ("afro house", "pop rap"); one that fits none can't be
// checked against what was heard, so it is left out.
const FAMILY_WORDS: [string, RegExp][] = [
  ["hip hop", /\b(hip hop|rap|trap|drill|grime|boom bap|crunk|hyphy|phonk|ratchet music|horrorcore|g-funk)\b/],
  ["r&b and soul", /\b(r&b|rhythm and blues|soul|funk|disco|motown|new jack swing|quiet storm|boogie)\b/],
  ["pop", /\b(pop|synthpop|electropop|britpop|hyperpop|europop|bubblegum)\b/],
  [
    "african",
    /\b(afro\w*|african\w*|amapiano|gqom|kwaito|highlife|bongo flava|gengetone|makossa|soukous|ndombolo|mbalax|juju|fuji|kizomba|kuduro|azonto|alte|naija|coupe-decale|bacardi)\b/,
  ],
  [
    "latin",
    /\b(latin\w*|reggaeton|salsa|bachata|merengue|cumbia|dembow|bossa nova|samba|tango|mariachi|ranchera|corridos?|banda|baile funk|funk carioca|brazilian funk|sertanejo|forro|vallenato|perreo|mpb|pagode|guaracha|bolero)\b/,
  ],
  ["caribbean", /\b(reggae|dancehall|ska|rocksteady|dub|soca|calypso|zouk|kompa|konpa|bouyon|lovers rock)\b/],
  [
    "electronic",
    /\b(electro\w*|edm|house|techno|trance|dubstep|drum and bass|dnb|jungle|garage|breakbeat|breakcore|ambient|idm|synthwave|vaporwave|hardstyle|footwork|juke|chillwave|downtempo|trip hop|lo-fi|lofi|eurodance|big room|future bass|bass music|dance|club|glitch|hyperpop|gabber|uk funky|riddim|chiptune|nightcore)\b/,
  ],
  ["rock", /\b(rock|punk|post-punk|grunge|emo|shoegaze|indie|alternative|new wave|britpop|psychedelic)\b/],
  ["metal", /\b(metal|metalcore|deathcore|grindcore|mathcore|djent|thrash|doom|sludge)\b/],
  ["jazz", /\b(jazz|swing|bebop|big band|bossa nova|ragtime|dixieland)\b/],
  ["blues", /\bblues\b/],
  ["country and folk", /\b(country|folk|bluegrass|americana|honky tonk|singer-songwriter|zydeco|cajun)\b/],
  ["classical", /\b(classical|baroque|opera|orchestral|symphonic|symphony|chamber music|choral|neoclassical)\b/],
  ["gospel and worship", /\b(gospel|worship|christian|ccm|praise|spirituals?|hymns?)\b/],
  [
    "asian",
    /\b(k-pop|j-pop|c-pop|t-pop|v-pop|mandopop|cantopop|j-rock|bollywood|bhangra|filmi|carnatic|hindustani|enka|anime|city pop|opm|punjabi|desi|indian\w*|chinese\w*|japanese\w*|korean\w*|thai\w*|qawwali|ghazal|dangdut|kayokyoku)\b/,
  ],
  ["middle eastern", /\b(arab\w*|khaleeji|mahraganat|rai|turkish\w*|persian\w*|mizrahi|middle eastern|dabke|shaabi|chaabi)\b/],
  ["world", /\b(flamenco|celtic|world|traditional|polka|fado|klezmer|chanson|schlager)\b/],
  ["soundtrack", /\b(soundtrack|film score|score|video game music|cinematic|musical theatre|show tunes|anime|trailer music)\b/],
];

export function familiesOf(genre: string): string[] {
  return FAMILY_WORDS.filter(([, re]) => re.test(genre)).map(([family]) => family);
}

/** The song's genres, best first, that sit in a family the listener heard. */
export function confirmedGenres(songGenres: string[], heard: ScoredLabel[]): string[] {
  const families = new Set(heard.map((f) => f.name));
  return songGenres.filter((g) => familiesOf(g).some((f) => families.has(f))).slice(0, MAX_EXACT_GENRES);
}

/**
 * The metadata and categories a file gets once its song's genres are known or
 * gone, or {} when nothing changes or it hasn't been described yet.
 */
export function songGenresPatch(
  row: { metadata?: unknown; categories?: unknown } | null | undefined,
  songGenres: string[],
): { metadata?: Record<string, unknown>; categories?: string[] } {
  const metadata =
    row?.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
      ? (row.metadata as Record<string, unknown>)
      : null;
  const sound = metadata?.sound as Partial<StoredSound> | undefined;
  if (!metadata || !sound || sound.v !== 2 || !Array.isArray(sound.genres)) return {};
  const families = scoredList(sound.families, 1, 3);
  if (!families) return {};
  const exact = confirmedGenres(songGenres, families);
  const before = Array.isArray(sound.exact_genres) ? sound.exact_genres : [];
  if (exact.length === before.length && exact.every((g, i) => g === before[i])) return {};

  const next = { ...sound, exact_genres: exact } as StoredSound;
  const { categories, added } = mergeCategories(row?.categories, sound.added_categories, categoriesFor(next));
  return { metadata: { ...metadata, sound: { ...next, added_categories: added } }, categories };
}

/**
 * Swaps the categories an older description added for the new ones, leaving
 * everything the owner or the upload pipeline set alone. Returns the new list
 * and which of its entries this description added.
 */
export function mergeCategories(
  current: unknown,
  previouslyAdded: unknown,
  wanted: string[],
): { categories: string[]; added: string[] } {
  const list = Array.isArray(current) ? current.filter((c): c is string => typeof c === "string") : [];
  const prev = new Set(
    (Array.isArray(previouslyAdded) ? previouslyAdded : [])
      .filter((c): c is string => typeof c === "string")
      .map((c) => c.toLowerCase()),
  );
  const kept = list.filter((c) => !prev.has(c.toLowerCase()));
  const have = new Set(kept.map((c) => c.toLowerCase()));
  const added: string[] = [];
  for (const c of wanted) {
    if (have.has(c.toLowerCase())) continue;
    have.add(c.toLowerCase());
    added.push(c);
  }
  return { categories: [...kept, ...added], added };
}
