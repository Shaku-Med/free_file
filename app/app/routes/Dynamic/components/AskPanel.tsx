import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { BookOpen, MessageCircleQuestionMark, SquarePen, X } from "lucide-react";
import { motion, AnimatePresence, animate, useDragControls, useMotionValue, useReducedMotion, type MotionStyle } from "framer-motion";
import { useCloseOnTimestampSeek } from "~/lib/hooks/useCloseOnTimestampSeek";
import { MAX_QUESTION, useAskChat, type AskTurn } from "~/lib/ask/useAskChat";
import { cn } from "~/lib/utils";
import AskMarkdown from "~/components/Ask/AskMarkdown";
import { Composer, CopyButton, Dots, LookupLine, QueueLine, WaitLine, useSmoothText } from "~/components/Ask/AskParts";


// The reel rail's Ask button uses the same id, so closing returns focus there too.
const LAUNCHER_ATTR = "data-ask-launcher";
const DOCK_ID = "ask-dock";

const SUGGESTIONS = ["Summarize this video", "What is said in it?", "What are the key moments?"];

const EASE = [0.2, 0, 0, 1] as const;
const SPRING = { type: "spring", stiffness: 380, damping: 34, mass: 0.9 } as const;
// The user bubble's corners: rounded, with a small tail corner bottom right.
const BUBBLE_RADIUS = "18px 18px 6px 18px";
const BUBBLE_PAD_X = 14;
const BUBBLE_PAD_Y = 8;
const BUBBLE_FONT_PX = 14;

type Rect = { left: number; top: number; width: number; height: number };

/** A sent question on its way from the composer (or a suggestion) to its bubble. */
type Flight = {
  id: number;
  text: string;
  from: Rect;
  to: Rect | null;
  /** Text offset and size where it started, so it lifts straight off the field. */
  textX: number;
  textY: number;
  scale: number;
  fromChip: boolean;
};

interface AskPanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  fileId: string;
  uniqueId: string;
  duration?: number;
  /** On wide screens, sit inside the parent (a side dock) instead of floating. */
  docked?: boolean;
}

function rectOf(el: Element | null): Rect | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

function useWide(): boolean {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1024px)");
    const sync = () => setWide(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  return wide;
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      className="inline-flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {children}
    </button>
  );
}

/**
 * How far the on-screen keyboard (and the browser panning to make room for it)
 * pushes in the visible area, so the sheet can sit just above the keyboard.
 */
function useKeyboardInsets(active: boolean): { top: number; bottom: number } {
  const [insets, setInsets] = useState({ top: 0, bottom: 0 });
  useEffect(() => {
    const vv = window.visualViewport;
    if (!active || !vv) return;
    const sync = () => {
      const top = Math.max(0, Math.round(vv.offsetTop));
      const bottom = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      setInsets((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
    };
    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
      setInsets({ top: 0, bottom: 0 });
    };
  }, [active]);
  return insets;
}

function Answer({ turn, fileId, duration }: { turn: AskTurn; fileId: string; duration?: number }) {
  const shown = useSmoothText(turn.content, !!turn.live);
  const typing = !!turn.live || shown.length < turn.content.length;
  const lookup = turn.searching ?? turn.searched;
  const caret = typing ? (
    <span
      aria-hidden
      className="ml-0.5 inline-block h-[1.1em] w-[2px] translate-y-[0.2em] animate-pulse rounded-full bg-foreground/70"
    />
  ) : null;

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25, ease: EASE }}
      className="w-full min-w-0 self-start"
    >
      {lookup && <LookupLine query={lookup} active={!!turn.searching} />}
      {!turn.content && turn.live ? (
        turn.queued ? (
          <QueueLine seconds={turn.queued.seconds} at={turn.queued.at} />
        ) : (
          !turn.searching && <Dots />
        )
      ) : (
        <AskMarkdown text={shown} fileId={fileId} duration={duration} streaming={typing} tail={caret} />
      )}
      {!typing && (
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.2 }}>
          {turn.sources && turn.sources.length > 0 && (
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {turn.sources.map((s) => (
                <a
                  key={s.url}
                  href={s.url}
                  target="_blank"
                  rel="noopener noreferrer nofollow ugc"
                  aria-label={`${s.title} on Wikipedia, opens in a new tab`}
                  className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-muted/70 px-2.5 py-1 text-xs text-foreground/80 transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <BookOpen className="size-3 shrink-0" aria-hidden />
                  <span className="truncate">{s.title}</span>
                </a>
              ))}
            </div>
          )}
          <div className="mt-1 flex items-center gap-2">
            {turn.content && <CopyButton text={turn.content} />}
            {turn.note && <span className="text-xs text-muted-foreground">{turn.note}</span>}
          </div>
        </motion.div>
      )}
    </motion.div>
  );
}

/**
 * The question lifting off the composer and settling into its bubble: the
 * text glides to where the bubble's text sits while the bubble's fill grows
 * around it, and the text color crosses over to the bubble's.
 */
function Ghost({ flight, onLanded }: { flight: Flight & { to: Rect }; onLanded: () => void }) {
  const { from, to } = flight;
  // Same four corner values on both ends, so the corners morph rather than jump.
  const r0 = flight.fromChip ? from.height / 2 : 12;
  return createPortal(
    <motion.div
      aria-hidden
      className="pointer-events-none fixed z-[calc(var(--z-comment-dock)+1)] max-lg:z-[var(--z-ask-sheet)]"
      style={{ left: to.left, top: to.top }}
      initial={{ x: from.left - to.left, y: from.top - to.top, width: from.width, height: from.height }}
      animate={{ x: 0, y: 0, width: to.width, height: to.height }}
      transition={SPRING}
      onAnimationComplete={onLanded}
    >
      <motion.div
        className="absolute inset-0 bg-primary"
        initial={{ opacity: flight.fromChip ? 0.35 : 0, borderRadius: `${r0}px ${r0}px ${r0}px ${r0}px` }}
        animate={{ opacity: 1, borderRadius: BUBBLE_RADIUS }}
        transition={{ duration: 0.3, ease: EASE }}
      />
      <motion.div
        className="absolute origin-top-left whitespace-pre-wrap break-words text-sm leading-5"
        style={{ width: to.width - BUBBLE_PAD_X * 2 }}
        initial={{ x: flight.textX, y: flight.textY, scale: flight.scale }}
        animate={{ x: BUBBLE_PAD_X, y: BUBBLE_PAD_Y, scale: 1 }}
        transition={SPRING}
      >
        <motion.span
          className="absolute inset-0 text-foreground"
          initial={{ opacity: 1 }}
          animate={{ opacity: 0 }}
          transition={{ duration: 0.25, ease: EASE }}
        >
          {flight.text}
        </motion.span>
        <motion.span
          className="relative text-primary-foreground"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.25, ease: EASE }}
        >
          {flight.text}
        </motion.span>
      </motion.div>
    </motion.div>,
    document.body,
  );
}

/**
 * The chat itself, floating at the side on wide screens (or filling a side
 * dock when docked) and as a sheet over the whole page on phones. It is mounted
 * once per video and keeps the chat while closed, so layout changes and
 * resizes never reset it.
 */
export default function AskPanel({ open, onOpenChange, fileId, uniqueId, duration, docked = false }: AskPanelProps) {
  const reduce = useReducedMotion();
  const wide = useWide();
  const inline = docked && wide;
  const sheet = open && !wide;
  const keyboard = useKeyboardInsets(sheet);
  const drag = useDragControls();
  const sheetY = useMotionValue(0);
  const dockRef = useRef<HTMLElement>(null);
  const [mounted, setMounted] = useState(false);
  const [draft, setDraft] = useState("");
  const [flight, setFlight] = useState<Flight | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const stickRef = useRef(true);
  const { turns, setTurns, pending, error, retryIn, send, stop, reset } = useAskChat({
    path: "/api/ask",
    extra: () => ({ uniqueId }),
    onUnanswered: (question, id) => {
      setFlight((f) => (f?.id === id ? null : f));
      setDraft(question);
    },
  });
  const hasTurns = turns.length > 0;

  useEffect(() => setMounted(true), []);

  useEffect(() => {
    if (!open) {
      setFlight(null);
      setTurns((prev) => (prev.some((t) => t.landing) ? prev.map((t) => ({ ...t, landing: false })) : prev));
      return;
    }
    // On a phone the field would pull the keyboard up, so focus the sheet instead.
    requestAnimationFrame(() => (wide ? inputRef.current : dockRef.current)?.focus({ preventScroll: true }));
  }, [open, wide]);

  // The phone sheet covers the player, so a tapped time steps it aside to show the jump.
  const closeForSeek = useCallback(() => onOpenChange(false), [onOpenChange]);
  useCloseOnTimestampSeek(sheet, closeForSeek, fileId);

  // Follow the answer as it types out, unless the viewer scrolled up to read.
  useEffect(() => {
    const list = listRef.current;
    const content = contentRef.current;
    if (!open || !list || !content || typeof ResizeObserver === "undefined") return;
    list.scrollTop = list.scrollHeight;
    const ro = new ResizeObserver(() => {
      if (stickRef.current) list.scrollTop = list.scrollHeight;
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, [open, hasTurns]);

  // Find where the new bubble sits, then let the ghost fly there before paint.
  useLayoutEffect(() => {
    if (!flight || flight.to) return;
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
    const to = rectOf(list?.querySelector(`[data-turn="${flight.id}"]`) ?? null);
    if (!to) {
      setFlight(null);
      setTurns((prev) => prev.map((t) => (t.id === flight.id ? { ...t, landing: false } : t)));
      return;
    }
    setFlight({ ...flight, to });
  }, [flight]);

  function land(id: number) {
    setFlight((f) => (f?.id === id ? null : f));
    setTurns((prev) => prev.map((t) => (t.id === id ? { ...t, landing: false } : t)));
  }

  function close() {
    onOpenChange(false);
    // A page can hold more than one launcher (reels keep hidden copies), so focus the one on screen.
    [...document.querySelectorAll<HTMLElement>(`[${LAUNCHER_ATTR}]`)]
      .find((el) => el.getClientRects().length > 0)
      ?.focus({ preventScroll: true });
  }

  function newChat() {
    reset();
    setFlight(null);
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
  }

  function ask(question: string, chip?: HTMLElement | null) {
    const origin = chip ?? inputRef.current;
    const from = reduce ? null : rectOf(origin);
    const id = send(question, !!from);
    if (id === null) return;
    if (from && origin) {
      const style = getComputedStyle(origin);
      const fontPx = parseFloat(style.fontSize) || BUBBLE_FONT_PX;
      setFlight({
        id,
        text: question.trim().slice(0, MAX_QUESTION),
        from,
        to: null,
        textX: parseFloat(style.paddingLeft) || 0,
        textY: parseFloat(style.paddingTop) || 0,
        scale: fontPx / BUBBLE_FONT_PX,
        fromChip: !!chip,
      });
    }
    stickRef.current = true;
    setDraft("");
  }

  const onSubmit = () => (pending ? stop() : ask(draft));

  // While a question is in flight the reply waits, so the bubble it aims
  // for doesn't move under it.
  const flying = flight !== null;
  const shownTurns = flying ? turns.filter((t) => t.role === "user" || t.id < flight.id) : turns;
  const waiting = pending && !flying && turns[turns.length - 1]?.role === "user";

  if (!mounted) return null;

  const panel = (
    <AnimatePresence>
        {sheet && (
          <motion.div
            key="ask-backdrop"
            aria-hidden
            className="fixed inset-0 z-[var(--z-ask-sheet)] bg-black/60"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2, ease: EASE }}
            onClick={close}
          />
        )}
        {open && (
          <motion.aside
            key="ask-dock"
            ref={dockRef}
            id={DOCK_ID}
            role={wide ? undefined : "dialog"}
            aria-modal={wide ? undefined : true}
            aria-label="Ask about this video"
            tabIndex={-1}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                close();
              }
            }}
            drag={wide ? false : "y"}
            dragListener={false}
            dragControls={drag}
            // Bound at the top only: a bottom bound springs back the moment the
            // finger lifts, tugging a closing sheet up before its exit starts.
            dragConstraints={{ top: 0 }}
            dragElastic={{ top: 0 }}
            onDragEnd={(_, info) => {
              if (info.offset.y > 120 || (info.offset.y > 48 && info.velocity.y > 600)) close();
              else animate(sheetY, 0, reduce ? { duration: 0.15 } : SPRING);
            }}
            initial={reduce || inline ? { opacity: 0 } : wide ? { opacity: 0, x: 28, scale: 0.98 } : { y: "100%" }}
            animate={reduce || inline ? { opacity: 1 } : wide ? { opacity: 1, x: 0, scale: 1 } : { y: 0 }}
            exit={reduce || inline ? { opacity: 0 } : wide ? { opacity: 0, x: 28, scale: 0.98 } : { y: "100%" }}
            transition={reduce || inline ? { duration: 0.15 } : SPRING}
            style={
              wide
                ? undefined
                : ({ y: sheetY, "--kb-top": `${keyboard.top}px`, "--kb-bottom": `${keyboard.bottom}px` } as MotionStyle)
            }
            className={cn(
              "flex flex-col overflow-hidden outline-none",
              inline
                ? "h-full min-h-0 w-full bg-background text-foreground"
                : [
                    "fixed bg-popover text-popover-foreground shadow-2xl",
                    "inset-x-0 z-[var(--z-ask-sheet)] mx-auto max-w-2xl rounded-t-2xl border-t border-border sm:border-x",
                    "top-[calc(env(safe-area-inset-top)+0.75rem+var(--kb-top,0px))] bottom-[var(--kb-bottom,0px)]",
                    "lg:inset-x-auto lg:right-4 lg:bottom-4 lg:top-[calc(var(--app-top-nav-h,3.5rem)+0.75rem)] lg:z-[var(--z-comment-dock)] lg:mx-0 lg:w-[400px] lg:max-w-none lg:origin-right lg:rounded-2xl lg:border",
                  ],
            )}
          >
            <header
              onPointerDown={(e) => {
                if (!wide && !(e.target as Element).closest("button")) drag.start(e);
              }}
              className="relative flex shrink-0 items-center gap-2.5 border-b border-border/60 py-2.5 pl-3.5 pr-2 max-lg:touch-none max-lg:pt-5"
            >
              <span
                aria-hidden
                className="absolute left-1/2 top-2 h-1 w-9 -translate-x-1/2 rounded-full bg-muted-foreground/30 lg:hidden"
              />
              <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted">
                <MessageCircleQuestionMark className="size-4 text-foreground/80" aria-hidden />
              </span>
              <div className="min-w-0 flex-1">
                <h2 className="text-sm font-semibold leading-tight text-foreground">Ask</h2>
                <p className="truncate text-xs text-muted-foreground">About this video</p>
              </div>
              <AnimatePresence initial={false}>
                {hasTurns && (
                  <motion.div
                    key="new"
                    initial={{ opacity: 0, scale: 0.8 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.8 }}
                    transition={{ duration: 0.15 }}
                  >
                    <IconButton label="New chat" onClick={newChat}>
                      <SquarePen className="size-4" aria-hidden />
                    </IconButton>
                  </motion.div>
                )}
              </AnimatePresence>
              <IconButton label="Close" onClick={close}>
                <X className="size-4" aria-hidden />
              </IconButton>
            </header>

            <div
              ref={listRef}
              onScroll={(e) => {
                const el = e.currentTarget;
                stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
              }}
              className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-3.5 [scrollbar-width:thin]"
              aria-live="polite"
              aria-busy={pending}
            >
              <div ref={contentRef} className="flex flex-1 flex-col gap-4 py-4">
                {hasTurns ? (
                  <>
                    {shownTurns.map((t) =>
                      t.role === "user" ? (
                        <div
                          key={t.id}
                          data-turn={t.id}
                          className={cn(
                            "max-w-[85%] self-end bg-primary px-3.5 py-2 text-sm leading-5 text-primary-foreground",
                            t.landing && "invisible",
                          )}
                          style={{ borderRadius: BUBBLE_RADIUS }}
                        >
                          <span className="whitespace-pre-wrap break-words">{t.content}</span>
                        </div>
                      ) : (
                        <Answer key={t.id} turn={t} fileId={fileId} duration={duration} />
                      ),
                    )}
                    {retryIn !== null ? (
                      <WaitLine text={`Lots of people are asking right now. Asking again in ${retryIn}s`} />
                    ) : (
                      waiting && <Dots />
                    )}
                  </>
                ) : (
                  <div className="mt-auto flex flex-col gap-4">
                    <motion.div
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.3, ease: EASE }}
                    >
                      <p className="text-[15px] font-medium text-foreground">Ask anything about this video</p>
                      <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
                        Answers come from its captions, frames and details. Facts about songs and topics come from
                        Wikipedia.
                      </p>
                    </motion.div>
                    <div className="flex flex-col items-start gap-2">
                      {SUGGESTIONS.map((s, i) => (
                        <motion.button
                          key={s}
                          type="button"
                          disabled={pending}
                          onClick={(e) => ask(s, e.currentTarget)}
                          initial={{ opacity: 0, y: 8 }}
                          animate={{ opacity: 1, y: 0 }}
                          transition={{ duration: 0.3, ease: EASE, delay: 0.08 + i * 0.05 }}
                          whileTap={reduce ? undefined : { scale: 0.97 }}
                          className="rounded-full border border-border bg-background px-3.5 py-1.5 text-xs text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {s}
                        </motion.button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>

            <div
              className={cn(
                "shrink-0 px-3 pb-3 pt-1",
                keyboard.bottom === 0 && "max-lg:pb-[max(0.75rem,env(safe-area-inset-bottom))]",
              )}
            >
              <AnimatePresence initial={false}>
                {error && (
                  <motion.p
                    key="err"
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: "auto" }}
                    exit={{ opacity: 0, height: 0 }}
                    className="px-1 pb-2 text-xs text-destructive"
                    role="alert"
                  >
                    {error}
                  </motion.p>
                )}
              </AnimatePresence>
              <Composer
                value={draft}
                onChange={setDraft}
                onSubmit={onSubmit}
                pending={pending}
                placeholder="Ask a question"
                inputRef={inputRef}
              />
              <p className="mt-2 px-1 text-[11px] leading-snug text-muted-foreground">
                Answers can be wrong. Chats are kept for 30 minutes.
              </p>
            </div>
          </motion.aside>
        )}
      </AnimatePresence>
  );

  return (
    <>
      {inline ? panel : createPortal(panel, document.body)}
      {open && flight?.to && <Ghost flight={flight as Flight & { to: Rect }} onLanded={() => land(flight.id)} />}
    </>
  );
}
