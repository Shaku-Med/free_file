/** A video card in an Ask search answer. Only what the card shows. */
export interface AskVideo {
  unique_id: string;
  title: string;
  kind: 'video' | 'short' | 'photo' | 'series';
  /** Path of the thumbnail, for ImageLoad. */
  thumb: string;
  duration: number;
  views: number;
  created_at: string;
  channel: string;
}

/** How many videos from earlier answers a follow up may carry. */
export const MAX_SHOWN = 8;

export interface AskSource {
  title: string;
  url: string;
  /** A freely licensed Wikimedia picture. */
  image?: string;
}

export const ASK_SOURCE_HOST = 'en.wikipedia.org';
const ASK_IMAGE_HOST = 'upload.wikimedia.org';
const MAX_URL = 500;

/** The address if it is a plain https one on this host and path, else null. */
function plainUrl(raw: unknown, host: string, path: string): string | null {
  if (typeof raw !== 'string' || raw.length > MAX_URL) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.hostname !== host || u.port || u.username || u.password) return null;
  return u.pathname.startsWith(path) && !u.search && !u.hash ? u.toString() : null;
}

/** Sources are links and pictures the viewer loads, so only Wikipedia's own pass. Checked on both ends. */
export function readAskSource(raw: unknown): AskSource | null {
  if (!raw || typeof raw !== 'object') return null;
  const { title, url, image } = raw as Record<string, unknown>;
  // eslint-disable-next-line no-control-regex
  const name = typeof title === 'string' ? title.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  const link = plainUrl(url, ASK_SOURCE_HOST, '/wiki/');
  if (!name || name.length > 200 || !link) return null;
  const picture = plainUrl(image, ASK_IMAGE_HOST, '/wikipedia/');
  return picture ? { title: name, url: link, image: picture } : { title: name, url: link };
}
