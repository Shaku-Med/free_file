/**
 * loadplayToken.server.ts
 *
 * Mints HMAC-SHA256 playback tokens that the Go LoadPlay service can
 * verify. The wire format must match exactly  see
 * `GoUpload/loadplay/internal/token/verify.go`.
 *
 * Token: `base64url(JSON_payload).base64url(HMAC_SHA256(secret, payload_b64url))`
 *
 * Both sides share `SEGMENT_TOKEN_SECRET` in env. Never expose to client.
 */

import { createHmac, createHash, randomBytes } from "crypto";
import { computeGuestPreviewSeconds } from "~/lib/guestPreviewLimit";

const SECRET_ENV = "SEGMENT_TOKEN_SECRET";
// Floors only — the real lifetime covers the whole video (see playbackTtlMs).
// A token that dies mid-video used to 403 a segment, forcing hls.js to reload
// the manifest → a black spinner every few minutes on long videos and on every
// seek past the expiry. The token is IP+UA bound, so a longer life doesn't open
// up link sharing (a leaked URL still won't play on another network/device).
const GUEST_PLAYBACK_TTL_MS = 5 * 60_000;
const SIGNED_IN_PLAYBACK_TTL_MS = 15 * 60_000;
// Hard cap so a token is never absurdly long-lived (matches the cast window).
const MAX_PLAYBACK_TTL_MS = 6 * 60 * 60_000;
// Headroom past the media length for pausing, seeking and DJ-style scrubbing.
const PLAYBACK_TTL_MARGIN_MS = 15 * 60_000;

/** Lifetime that outlives the actual watch: playable seconds + margin, clamped
 *  between a floor and the 6h cap. Keeps the token valid for the entire video
 *  so playback never reloads mid-stream. */
function playbackTtlMs(playableSeconds: number, floorMs: number): number {
  const span =
    (Number.isFinite(playableSeconds) && playableSeconds > 0
      ? playableSeconds * 1000
      : 0) + PLAYBACK_TTL_MARGIN_MS;
  return Math.min(MAX_PLAYBACK_TTL_MS, Math.max(floorMs, span));
}

/** LoadPlay CDN origin  override with `LOADPLAY_BASE_URL` in env. */
export const LOADPLAY_DEV_ORIGIN = "http://localhost:3006";
export const LOADPLAY_PROD_ORIGIN = "https://cdn.memories.brozy.org";

/** Strict private-IPv4 LITERAL check — never matches a DNS name, so a forged
 * Host like "192.168.1.9.evil.com" can't slip through (no host-header injection). */
function isPrivateIPv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some((n) => n > 255)) return false;
  const [a, b] = o;
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a === 127
  );
}

/**
 * DEV ONLY: when the app is opened over the LAN (e.g. a phone at
 * 192.168.1.169:3000), `localhost` would point the phone at ITSELF. Rewrite the
 * loadplay origin to that same private IP on loadplay's dev port so the phone
 * reaches the dev machine.
 *
 * Hardened: accepts only a private-IPv4 *literal* Host, and always uses OUR
 * configured dev port (never a port from the client), so even a spoofed Host
 * header can at most point playback at another private IP on our dev port —
 * never an external/arbitrary server. Returns null (→ localhost) otherwise.
 */
function devLanLoadplayOrigin(request: Request | undefined): string | null {
  if (!request) return null;
  try {
    const host = request.headers.get("host") ?? new URL(request.url).host;
    const hostname = host.split(":")[0].trim().toLowerCase();
    if (!isPrivateIPv4(hostname) || hostname === "127.0.0.1") return null;
    const devPort = new URL(LOADPLAY_DEV_ORIGIN).port || "3006";
    return `http://${hostname}:${devPort}`;
  } catch {
    return null;
  }
}

/** Public LoadPlay origin for the current environment (request-aware in dev). */
export function getLoadplayBaseUrl(request?: Request): string {
  const override = process.env.LOADPLAY_BASE_URL?.trim();
  if (override) return override.replace(/\/+$/, "");
  const isProd =
    process.env.APP_ENV === "production" ||
    process.env.NODE_ENV === "production";
  if (isProd) return LOADPLAY_PROD_ORIGIN;
  // Dev: prefer the LAN IP the request arrived on (so phones reach loadplay),
  // else fall back to localhost.
  return devLanLoadplayOrigin(request) ?? LOADPLAY_DEV_ORIGIN;
}

function getSecret(): Buffer {
  const raw = process.env[SECRET_ENV];
  if (!raw) return Buffer.alloc(0);
  return Buffer.from(raw, "utf8");
}

function b64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export interface MintInput {
  fileId: string;
  userId?: string;
  path: string;
  ttlMs?: number;
  ipHash?: string;
  uaHash?: string;
  nonce?: string;
  guestLimitSeconds?: number;
  /** Cast token: a TV/Cast device (no browser Origin/Referer, different UA)
   *  fetches the stream itself. loadplay skips the origin/referer guard + UA
   *  bind for these, but still enforces IP scope + fresh nonce + expiry. */
  cast?: boolean;
  /** Keyed: loadplay encrypts the segments and only hands the key to a page
   *  holding this playback's proof (see GoUpload/loadplay/internal/handler/key.go). */
  keyed?: boolean;
}

export interface MintResult {
  token: string;
  exp: number;
  /** The page's proof secret for a keyed token. */
  proof?: string;
}

/** On unless PLAYBACK_ENCRYPT=0, the switch for turning it off in a hurry. */
export function playbackKeyed(): boolean {
  return process.env.PLAYBACK_ENCRYPT?.trim() !== "0";
}

export function mintLoadplayToken(input: MintInput): MintResult | null {
  const secret = getSecret();
  if (secret.length === 0) return null;

  const ttl = Math.max(10_000, input.ttlMs ?? 5 * 60_000);
  const exp = Date.now() + ttl;

  const payload: Record<string, unknown> = {
    f: input.fileId,
    p: input.path,
    e: exp,
  };
  if (input.userId) payload.u = input.userId;
  if (
    !input.userId &&
    input.guestLimitSeconds != null &&
    Number.isFinite(input.guestLimitSeconds) &&
    input.guestLimitSeconds > 0
  ) {
    payload.g = Math.floor(input.guestLimitSeconds);
  }
  if (input.ipHash) payload.i = input.ipHash;
  if (input.uaHash) payload.a = input.uaHash;
  if (input.cast) payload.c = 1;
  // Always emit a nonce. LoadPlay binds the first fingerprint to use it
  // and rejects copies pasted into a different browser / network
  // even if the HMAC + expiry still check out.
  const nonce = input.nonce ?? b64url(randomBytes(12));
  payload.n = nonce;
  const keyed = Boolean(input.keyed) && !input.cast;
  if (keyed) payload.k = 1;

  const bodyJson = JSON.stringify(payload);
  const bodyB64 = b64url(Buffer.from(bodyJson, "utf8"));
  const sig = createHmac("sha256", secret).update(bodyB64).digest();
  const sigB64 = b64url(sig);

  const result: MintResult = { token: `${bodyB64}.${sigB64}`, exp };
  if (keyed) {
    // Same derivation as loadplay's proofKey.
    result.proof = b64url(
      createHmac("sha256", secret).update(`lp-proof-v1|${input.fileId}|${nonce}`).digest(),
    );
  }
  return result;
}

export function resolveHlsManifestPath(
  endpoint: string,
  fileType?: string | null,
): string | null {
  if (!endpoint) return null;
  const isHLS =
    fileType === "application/vnd.apple.mpegurl" ||
    endpoint.includes(".m3u8") ||
    endpoint.includes(".m2u8");
  if (!isHLS) return null;
  const clean = endpoint.replace(/^\//, "");
  if (clean.includes(".m3u8") || clean.includes(".m2u8")) return clean;
  return `${clean.replace(/\/?$/, "")}/master.m3u8`;
}

function loadplayBaseUrl(request?: Request): string {
  return getLoadplayBaseUrl(request);
}

/** Mint a signed LoadPlay master URL. All HLS playback goes through the CDN. */
export function buildPlaybackUrlForFile(
  file: {
    unique_id: string;
    endpoint?: string | null;
    file_type?: string | null;
    duration?: number | null;
  },
  userId?: string | null,
  bind?: { ipHash?: string; uaHash?: string },
  /** Dev: lets the base URL follow the LAN host the request came in on. */
  request?: Request,
): { url: string; proof?: string } | null {
  const baseUrl = loadplayBaseUrl(request);
  if (!file.unique_id) return null;
  const path = resolveHlsManifestPath(file.endpoint ?? "", file.file_type);
  if (!path) return null;

  const isGuest = !userId;
  const guestLimitSeconds = isGuest
    ? computeGuestPreviewSeconds(Number(file.duration) || 0)
    : undefined;

  const built = buildLoadplayUrl({
    baseUrl,
    fileId: file.unique_id,
    path,
    userId: userId ?? undefined,
    guestLimitSeconds,
    ipHash: bind?.ipHash,
    uaHash: bind?.uaHash,
    // Cover the whole watch: signed-in tokens track the video's duration;
    // guests only get a short preview, so theirs track the preview length.
    ttlMs: isGuest
      ? playbackTtlMs(guestLimitSeconds ?? 0, GUEST_PLAYBACK_TTL_MS)
      : playbackTtlMs(Number(file.duration) || 0, SIGNED_IN_PLAYBACK_TTL_MS),
    keyed: playbackKeyed(),
  });
  if (!built) return null;
  return built.proof ? { url: built.url, proof: built.proof } : { url: built.url };
}

// The TV can't ask for a new link partway through, so this one gets twice the
// video's length, and never less than an hour, to cover pausing.
const CAST_MIN_TTL_MS = 60 * 60_000;

function castTtlMs(duration?: number | null): number {
  const seconds = Number(duration) || 0;
  return seconds > 0 ? playbackTtlMs(seconds * 2, CAST_MIN_TTL_MS) : MAX_PLAYBACK_TTL_MS;
}

/**
 * Mint a cast-scoped LoadPlay master URL for a signed-in user. Flagged `cast`
 * so loadplay skips its browser-origin guard for this request. Deliberately
 * NOT IP-bound: on dual-stack home networks the browser reaches us over IPv6
 * while the Chromecast fetches over IPv4, so an IP bind minted from the
 * browser's address 401s the TV's first request and casting never starts.
 * No UA bind either (the TV's UA differs). loadplay's small device and network
 * budgets, expiry, the signed-in-only mint, and the tool-UA guard carry the
 * protection instead.
 */
export function buildCastUrlForFile(
  file: {
    unique_id: string;
    endpoint?: string | null;
    file_type?: string | null;
    duration?: number | null;
  },
  userId: string,
  request?: Request,
): string | null {
  const baseUrl = loadplayBaseUrl(request);
  if (!file.unique_id || !userId) return null;
  const path = resolveHlsManifestPath(file.endpoint ?? "", file.file_type);
  if (!path) return null;

  const built = buildLoadplayUrl({
    baseUrl,
    fileId: file.unique_id,
    path,
    userId,
    ttlMs: castTtlMs(file.duration),
    cast: true,
  });
  return built?.url ?? null;
}

export function buildLoadplayUrl(opts: {
  baseUrl: string;
  fileId: string;
  path: string;
  userId?: string;
  ttlMs?: number;
  guestLimitSeconds?: number;
  ipHash?: string;
  uaHash?: string;
  cast?: boolean;
  keyed?: boolean;
}): { url: string; exp: number; proof?: string } | null {
  const minted = mintLoadplayToken({
    fileId: opts.fileId,
    userId: opts.userId,
    path: opts.path,
    ttlMs: opts.ttlMs,
    guestLimitSeconds: opts.guestLimitSeconds,
    ipHash: opts.ipHash,
    uaHash: opts.uaHash,
    cast: opts.cast,
    keyed: opts.keyed,
  });
  if (!minted) return null;
  const base = opts.baseUrl.replace(/\/+$/, "");
  const safePath = opts.path
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  return {
    url: `${base}/v/${encodeURIComponent(opts.fileId)}/${safePath}?t=${minted.token}`,
    exp: minted.exp,
    proof: minted.proof,
  };
}

export function hashFingerprint(value: string): string {
  if (!value) return "";
  return b64url(createHash("sha256").update(value).digest()).slice(0, 16);
}
