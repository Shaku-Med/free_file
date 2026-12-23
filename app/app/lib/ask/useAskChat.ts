import { useCallback, useEffect, useRef, useState } from "react";
import { signedFetch } from "~/lib/Security/requestSigning.client";
import { ASK_MESSAGES, askMessage } from "~/lib/askMessages";
import { readAskSource, type AskSource, type AskVideo } from "./types";

export const MAX_QUESTION = 500;
const MAX_ANSWER_CHARS = 6000;
const MAX_SOURCES = 5;
const CHAT_ID_RE = /^[a-f0-9]{32}$/;
const FALLBACK_ERROR = "Something went wrong. Try again.";
const CUT_NOTE = "Cut short. Ask about the part you need.";
const MAX_WAIT_SECONDS = 120;
// When it's busy the question is sent again by itself this many times.
const BUSY_RETRIES = 2;

export type AskTurn = {
  id: number;
  role: "user" | "assistant";
  content: string;
  /** Still arriving from the server. */
  live?: boolean;
  /** Why the answer ended early, shown under it. */
  note?: string;
  /** The Wikipedia lookup running now, then the one that ran. */
  searching?: string;
  searched?: string;
  sources?: AskSource[];
  /** What the site's search found, which the answer points at by number. */
  videos?: AskVideo[];
  /** A user bubble hidden while its text flies in from the composer. */
  landing?: boolean;
  /** Waiting in line for the model: the expected seconds and when that was said. */
  queued?: { seconds: number; at: number };
};

/** A failure written here, so its message is safe to show. Any other error shows FALLBACK_ERROR. */
class AskError extends Error {}

/** The model's line is full; retry is how many seconds until it is worth asking again. */
class BusyError extends AskError {
  constructor(readonly retry: number) {
    super(BusyError.isLong(retry) ? ASK_MESSAGES.later : `${ASK_MESSAGES.busy} Try again in ${retry}s.`);
  }

  /** The server caps its wait here, so the real one may be far longer, like Ask's daily share running out. */
  static isLong(retry: number) {
    return retry >= MAX_WAIT_SECONDS;
  }
}

const waitSeconds = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_WAIT_SECONDS ? value : null;

/** Waits out a busy spell, ticking each second, unless the viewer stops it. */
function countdown(seconds: number, signal: AbortSignal, onTick: (left: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    let left = seconds;
    onTick(left);
    const timer = setInterval(() => {
      left -= 1;
      if (left > 0) return onTick(left);
      clearInterval(timer);
      resolve();
    }, 1000);
    signal.addEventListener(
      "abort",
      () => {
        clearInterval(timer);
        reject(new DOMException("Stopped", "AbortError"));
      },
      { once: true },
    );
  });
}

type StreamHandlers = {
  onChat: (id: string) => void;
  onWait: (seconds: number) => void;
  onSearch: (query: string) => void;
  onVideos: (videos: AskVideo[]) => void;
  onSources: (sources: AskSource[]) => void;
  onText: (text: string) => void;
  onCut: () => void;
};

/** Reads the answer stream: one JSON event per line, ending in "done" or "err". */
async function readAnswer(res: Response, on: StreamHandlers): Promise<void> {
  const reader = res.body?.getReader();
  if (!reader) throw new AskError(FALLBACK_ERROR);
  const decoder = new TextDecoder();
  let buffer = "";
  let total = 0;
  let finished = false;
  // The server closes the stream right after "done", so read to the end
  // rather than cancelling, which would show as an aborted request.
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      if (finished) return;
      throw new AskError("The answer stopped early. Try again.");
    }
    if (finished) continue;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while (!finished && (nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      let ev: { t?: unknown; v?: unknown; n?: unknown; retry?: unknown; sources?: unknown; videos?: unknown };
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.t === "done") finished = true;
      else if (ev.t === "cut") on.onCut();
      else if (ev.t === "err") {
        const retry = waitSeconds(ev.retry);
        throw retry ? new BusyError(retry) : new AskError(askMessage(ev.v) ?? FALLBACK_ERROR);
      } else if (ev.t === "c" && typeof ev.v === "string" && CHAT_ID_RE.test(ev.v)) on.onChat(ev.v);
      else if (ev.t === "w") {
        const secs = waitSeconds(ev.n);
        if (secs) on.onWait(secs);
      }
      else if (ev.t === "v" && Array.isArray(ev.videos)) on.onVideos(ev.videos as AskVideo[]);
      else if (ev.t === "s" && typeof ev.v === "string") on.onSearch(ev.v.slice(0, 200));
      else if (ev.t === "r" && Array.isArray(ev.sources)) {
        const list = ev.sources.slice(0, MAX_SOURCES).map(readAskSource).filter((s): s is AskSource => !!s);
        if (list.length) on.onSources(list);
      } else if (ev.t === "d" && typeof ev.v === "string") {
        total += ev.v.length;
        if (total > MAX_ANSWER_CHARS) {
          on.onCut();
          void reader.cancel().catch(() => {});
          return;
        }
        on.onText(ev.v);
      }
    }
  }
}

interface AskChatOptions {
  path: string;
  /** Sent along with every question. */
  extra: (turns: AskTurn[]) => Record<string, unknown>;
  /** Nothing arrived, so the question goes back to be sent again. */
  onUnanswered: (question: string, id: number) => void;
  /** Keeps the chat under this name while the tab is open, so opening a video and coming back finds it. */
  keep?: string;
  /** Start empty even when a chat was kept. */
  fresh?: boolean;
}

/** Only ever written in the browser. On the server this would be shared by everyone. */
const kept = new Map<string, { turns: AskTurn[]; chat: string | null }>();

/** One chat with Ask: sending, waiting in line, streaming the answer in, stopping and starting over. */
export function useAskChat({ path, extra, onUnanswered, keep, fresh }: AskChatOptions) {
  const [before] = useState(() => (keep && !fresh ? kept.get(keep) : undefined));
  const [turns, setTurns] = useState<AskTurn[]>(before?.turns ?? []);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryIn, setRetryIn] = useState<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const chatRef = useRef<string | null>(before?.chat ?? null);
  const nextId = useRef(before?.turns.reduce((max, t) => Math.max(max, t.id), 0) ?? 0);

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    if (!keep) return;
    // Leaving ends a running answer, so what comes back is what had arrived.
    const settled = turns.map((t) => (t.live ? { ...t, live: false, searching: undefined, queued: undefined, note: "Stopped" } : t));
    const answered = settled.filter((t, i) => (t.role === "user" ? settled[i + 1]?.role === "assistant" && !!settled[i + 1].content : !!t.content));
    if (answered.length) kept.set(keep, { turns: answered, chat: chatRef.current });
    else kept.delete(keep);
  }, [keep, turns]);

  const stop = useCallback(() => abortRef.current?.abort(), []);

  const reset = useCallback(() => {
    // Dropping the controller first tells the old answer it no longer owns the chat.
    const old = abortRef.current;
    abortRef.current = null;
    old?.abort();
    chatRef.current = null;
    setPending(false);
    setRetryIn(null);
    setTurns([]);
    setError(null);
  }, []);

  async function run(id: number, question: string, more: Record<string, unknown>) {
    const controller = new AbortController();
    abortRef.current = controller;
    const current = () => abortRef.current === controller;
    const update = (change: (t: AskTurn) => AskTurn) => {
      if (!current()) return;
      setTurns((prev) => {
        const last = prev[prev.length - 1];
        return last?.role === "assistant" ? [...prev.slice(0, -1), change(last)] : prev;
      });
    };

    let received = "";
    // A question that never got an answer leaves no chat behind on the server.
    const priorChat = chatRef.current;
    const attempt = async () => {
      const res = await signedFetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...more, question, ...(chatRef.current ? { conversationId: chatRef.current } : {}) }),
        signal: controller.signal,
      });
      if (!res.ok || !(res.headers.get("content-type") || "").includes("application/x-ndjson")) {
        const json = (await res.json().catch(() => null)) as { error?: unknown; retryAfter?: unknown } | null;
        const retry = res.status === 503 ? waitSeconds(json?.retryAfter) : null;
        if (retry) throw new BusyError(retry);
        throw new AskError(askMessage(json?.error) ?? FALLBACK_ERROR);
      }
      if (!current()) return;
      setTurns((prev) => [...prev, { id: ++nextId.current, role: "assistant", content: "", live: true }]);
      await readAnswer(res, {
        onChat: (chat) => {
          if (current()) chatRef.current = chat;
        },
        onWait: (seconds) => update((t) => ({ ...t, queued: { seconds, at: Date.now() } })),
        onVideos: (videos) => update((t) => ({ ...t, videos })),
        onSearch: (query) => update((t) => ({ ...t, searching: query, queued: undefined })),
        onSources: (sources) =>
          update((t) => ({
            ...t,
            searched: t.searching ?? t.searched,
            searching: undefined,
            sources: [...(t.sources ?? []), ...sources].slice(0, MAX_SOURCES),
          })),
        onText: (text) => {
          received += text;
          update((t) => ({
            ...t,
            content: t.content + text,
            searched: t.searching ?? t.searched,
            searching: undefined,
            queued: undefined,
          }));
        },
        onCut: () => update((t) => ({ ...t, note: CUT_NOTE })),
      });
    };
    try {
      for (let tries = 0; ; tries++) {
        try {
          await attempt();
          break;
        } catch (e) {
          if (!(e instanceof BusyError) || BusyError.isLong(e.retry) || received || tries >= BUSY_RETRIES || !current()) throw e;
          // Nothing came back yet, so wait it out and send the same question again.
          chatRef.current = priorChat;
          setTurns((prev) => (prev[prev.length - 1]?.role === "assistant" ? prev.slice(0, -1) : prev));
          // A little spread, so everyone told the same wait doesn't come back at once.
          await countdown(e.retry + Math.floor(Math.random() * 3), controller.signal, (left) => {
            if (current()) setRetryIn(left);
          });
          if (current()) setRetryIn(null);
        }
      }
      update((t) => ({ ...t, live: false, searched: t.searching ?? t.searched, searching: undefined, queued: undefined }));
    } catch (e) {
      // A new chat started meanwhile; this answer has nowhere to go.
      if (!current()) return;
      setRetryIn(null);
      const stopped = controller.signal.aborted;
      if (received) {
        update((t) => ({
          ...t,
          live: false,
          searching: undefined,
          queued: undefined,
          note: stopped ? "Stopped" : "The answer stopped early.",
        }));
      } else {
        chatRef.current = priorChat;
        setTurns((prev) => {
          const out = prev[prev.length - 1]?.role === "assistant" ? prev.slice(0, -1) : prev;
          return out[out.length - 1]?.id === id ? out.slice(0, -1) : out;
        });
        onUnanswered(question, id);
        if (!stopped) setError(e instanceof AskError && e.message ? e.message : FALLBACK_ERROR);
      }
    } finally {
      if (current()) {
        abortRef.current = null;
        setPending(false);
      }
    }
  }

  /** Sends a question and returns its turn id, or null when there is nothing to send. */
  function send(text: string, landing = false): number | null {
    const question = text.trim().slice(0, MAX_QUESTION);
    if (!question || pending) return null;
    const id = ++nextId.current;
    setTurns((prev) => [...prev, { id, role: "user", content: question, landing }]);
    setError(null);
    setPending(true);
    void run(id, question, extra(turns));
    return id;
  }

  return { turns, setTurns, pending, error, retryIn, send, stop, reset };
}
