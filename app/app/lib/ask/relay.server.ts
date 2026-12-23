import { isAuthenticated } from '~/lib/Security/Password';
import { assertSafeRequest } from '~/lib/Security/requestGuard.server';
import { isSameOrigin } from '~/lib/Security/sameOrigin.server';
import {
  BodyTooLargeError,
  claimSignature,
  readBodyForSigning,
  validateRequestSignature,
} from '~/lib/Security/requestSignature.server';
import { getCookie } from '~/lib/Security/Token';
import { RateLimiter, rateLimiter } from '~/routes/Auth/fun/rateLimit.server';
import { ASK_MESSAGES } from '~/lib/askMessages';
import { readAskSource, type AskSource, type AskVideo } from './types';

// What asking about a video and the Ask search page share: who may ask, and
// passing GoUpload's answer on to the browser.

const MAX_BODY_BYTES = 16 * 1024;
const MAX_QUESTION = 500;
const MAX_SOURCES = 5;
const MAX_SEARCH_TEXT = 200;
const UPSTREAM_TIMEOUT_MS = 75_000;
const MAX_STREAM_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 16 * 1024;
const MAX_ANSWER_CHARS = 6000;
const CHAT_ID_RE = /^[a-f0-9]{32}$/;
const UNAVAILABLE = ASK_MESSAGES.unavailable;
const BUSY = ASK_MESSAGES.busy;
const MAX_WAIT_SECONDS = 120;

type AskEvent =
  | { t: 'v'; videos: AskVideo[] }
  | { t: 'c'; v: string }
  | { t: 'w'; n: number }
  | { t: 's'; v: string }
  | { t: 'r'; sources: AskSource[] }
  | { t: 'd'; v: string }
  | { t: 'cut' }
  | { t: 'done' }
  | { t: 'err'; v: string; retry?: number };

/** Seconds to wait, as GoUpload reports them; anything odd reads as none. */
const waitSeconds = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_WAIT_SECONDS ? value : null;

export const askJson = (body: unknown, status = 200, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });

export function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || [...text].length > max) return null;
  return text;
}

/**
 * The question and the chat it continues. The chat itself lives on GoUpload,
 * so only its id travels, never past messages.
 */
export function readQuestion(body: Record<string, unknown>): { question: string; conversationId?: string } | null {
  const question = cleanText(body.question, MAX_QUESTION);
  if (!question) return null;
  const chat = body.conversationId;
  if (chat === undefined || chat === null || chat === '') return { question };
  if (typeof chat !== 'string' || !CHAT_ID_RE.test(chat)) return null;
  return { question, conversationId: chat };
}

const plain = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text && text.length <= max ? text : null;
};

/** Only known event shapes pass through, rebuilt rather than forwarded. Video cards never come from here. */
function readEvent(line: string): AskEvent | null {
  let ev: unknown;
  try {
    ev = JSON.parse(line);
  } catch {
    return null;
  }
  if (!ev || typeof ev !== 'object') return null;
  const { t, v, n, sources } = ev as Record<string, unknown>;
  if (t === 'd' && typeof v === 'string' && v) return { t: 'd', v };
  if (t === 'c' && typeof v === 'string' && CHAT_ID_RE.test(v)) return { t: 'c', v };
  if (t === 'w') {
    const secs = waitSeconds(n);
    return secs ? { t: 'w', n: secs } : null;
  }
  if (t === 's') {
    const q = plain(v, MAX_SEARCH_TEXT);
    return q ? { t: 's', v: q } : null;
  }
  if (t === 'r' && Array.isArray(sources)) {
    const list = sources.slice(0, MAX_SOURCES).map(readAskSource).filter((x): x is AskSource => !!x);
    return list.length ? { t: 'r', sources: list } : null;
  }
  if (t === 'cut') return { t: 'cut' };
  if (t === 'done') return { t: 'done' };
  if (t === 'err') {
    const retry = v === 'busy' ? waitSeconds(n) : null;
    return retry ? { t: 'err', v: BUSY, retry } : { t: 'err', v: UNAVAILABLE };
  }
  return null;
}

/** Relays GoUpload's answer stream line by line, with caps on size and time. */
function relay(
  upstream: ReadableStream<Uint8Array>,
  abort: AbortController,
  timer: ReturnType<typeof setTimeout>,
  first: AskEvent[],
) {
  const reader = upstream.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  let bytes = 0;
  let chars = 0;
  let finished = false;

  const stop = () => {
    clearTimeout(timer);
    abort.abort();
  };

  return new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const ev of first) ctrl.enqueue(encoder.encode(JSON.stringify(ev) + '\n'));
    },
    async pull(ctrl) {
      let sent = false;
      const send = (ev: AskEvent) => {
        ctrl.enqueue(encoder.encode(JSON.stringify(ev) + '\n'));
        sent = true;
      };
      const end = (ev?: AskEvent) => {
        if (ev) send(ev);
        finished = true;
        stop();
        ctrl.close();
      };
      try {
        // A piece can end mid line. Returning with nothing sent would leave the
        // browser waiting, since it only asks again once it gets something.
        while (!sent) {
          const { done, value } = await reader.read();
          if (done) {
            clearTimeout(timer);
            if (!finished) end({ t: 'err', v: UNAVAILABLE });
            return;
          }
          bytes += value.byteLength;
          if (bytes > MAX_STREAM_BYTES) return end({ t: 'err', v: UNAVAILABLE });
          buffer += decoder.decode(value, { stream: true });
          let nl: number;
          while ((nl = buffer.indexOf('\n')) >= 0) {
            const ev = readEvent(buffer.slice(0, nl));
            buffer = buffer.slice(nl + 1);
            if (!ev) continue;
            if (ev.t === 'done' || ev.t === 'err') return end(ev);
            if (ev.t === 'd') {
              chars += ev.v.length;
              if (chars > MAX_ANSWER_CHARS) {
                send({ t: 'cut' });
                return end({ t: 'done' });
              }
            }
            send(ev);
          }
          if (buffer.length > MAX_LINE_BYTES) return end({ t: 'err', v: UNAVAILABLE });
        }
      } catch {
        if (!finished) end({ t: 'err', v: UNAVAILABLE });
      }
    },
    cancel() {
      finished = true;
      stop();
      void reader.cancel().catch(() => {});
    },
  });
}

export interface OpenAsk<T> {
  base: string;
  secret: string;
  userId: string;
  body: T;
}

/** Checks who is asking and reads their signed body, or returns the refusal to send. */
export async function openAsk<T>(
  request: Request,
  parse: (body: Record<string, unknown>) => T | null,
): Promise<Response | OpenAsk<T>> {
  if (request.method !== 'POST') return askJson({ error: 'Method not allowed' }, 405);

  const blocked = assertSafeRequest(request, { apiFetchOnly: true });
  if (blocked) return blocked;
  if (!isSameOrigin(request)) return askJson({ error: 'Forbidden' }, 403);

  const base = (process.env.UPLOAD_SERVER_URL || process.env.GO_UPLOAD_URL || '').replace(/\/$/, '');
  const secret = process.env.UPLOAD_WEBHOOK_SECRET || '';
  if (!base || !secret) return askJson({ error: UNAVAILABLE }, 503);

  // Before the session lookup, so a flood of signed out calls never reaches the
  // database. Loose, since a whole campus can share one address.
  const crowd = await rateLimiter.checkLimit(RateLimiter.getClientIP(request), 'api-ask-ip', 120, 60_000, 60_000);
  if (!crowd.allowed) return askJson({ error: ASK_MESSAGES.tooFast }, 429);

  const user = await isAuthenticated(request, ['id']);
  if (!user?.id) return askJson({ error: ASK_MESSAGES.signIn }, 401);

  const cookieValue = getCookie('c_user', request.headers);
  if (!cookieValue) return askJson({ error: 'Unauthorized' }, 401);
  let body: Awaited<ReturnType<typeof readBodyForSigning>>;
  try {
    body = await readBodyForSigning(request, MAX_BODY_BYTES);
  } catch (e) {
    if (e instanceof BodyTooLargeError) return askJson({ error: 'Too long' }, 413);
    throw e;
  }
  const sig = validateRequestSignature(request, { cookieValue, bodyBytes: body.bytes });
  if (!sig.valid || !sig.mac) {
    const stale =
      sig.reason === 'stale_ts' || sig.reason === 'hmac_mismatch' || sig.reason === 'missing_sig_headers';
    return askJson({ error: 'Forbidden' }, 401, stale ? { 'X-Sig-Stale': '1' } : undefined);
  }

  const limit = await rateLimiter.checkLimit(String(user.id), 'api-ask', 8, 60_000, 5 * 60_000);
  if (!limit.allowed) {
    return askJson({ error: ASK_MESSAGES.tooFast }, 429);
  }
  if (!(await claimSignature(sig.mac))) return askJson({ error: 'Forbidden' }, 401);

  let parsed: T | null = null;
  try {
    const raw: unknown = body.json();
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) parsed = parse(raw as Record<string, unknown>);
  } catch {
    parsed = null;
  }
  if (!parsed) return askJson({ error: 'Invalid request' }, 400);
  return { base, secret, userId: String(user.id), body: parsed };
}

/** Sends a question to GoUpload and streams the answer back, after any events of our own. */
export async function relayAsk(
  request: Request,
  open: OpenAsk<unknown>,
  path: string,
  payload: Record<string, unknown>,
  first: AskEvent[] = [],
): Promise<Response> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), UPSTREAM_TIMEOUT_MS);
  // A viewer who leaves or presses stop ends the model call too.
  request.signal?.addEventListener('abort', () => abort.abort(), { once: true });
  let res: Response;
  try {
    res = await fetch(`${open.base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': open.secret },
      body: JSON.stringify({ ...payload, userId: open.userId }),
      signal: abort.signal,
    });
  } catch {
    clearTimeout(timer);
    return askJson({ error: UNAVAILABLE }, 502);
  }

  const streaming = res.ok && (res.headers.get('content-type') || '').startsWith('application/x-ndjson');
  if (!streaming || !res.body) {
    clearTimeout(timer);
    // GoUpload's own small JSON error, bounded anyway.
    const raw = res.status === 429 || res.status === 503 ? (await res.text().catch(() => '')).slice(0, 2048) : '';
    if (!raw) void res.body?.cancel().catch(() => {});
    let code: unknown;
    let retryAfter: number | null = null;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      code = parsed.error;
      retryAfter = waitSeconds(parsed.retry_after);
    } catch {
      code = null;
    }
    if (res.status === 404) return askJson({ error: ASK_MESSAGES.notAskable }, 404);
    if (res.status === 503 && code === 'busy' && retryAfter) {
      return askJson({ error: BUSY, retryAfter }, 503, { 'Retry-After': String(retryAfter) });
    }
    if (res.status === 429 && code === 'too_fast') {
      return askJson({ error: ASK_MESSAGES.oneAtATime }, 429);
    }
    if (res.status === 429) return askJson({ error: ASK_MESSAGES.dailyCap }, 429);
    return askJson({ error: UNAVAILABLE }, 502);
  }

  return new Response(relay(res.body, abort, timer, first), {
    status: 200,
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      // no-transform keeps the compression middleware from buffering the stream.
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}
