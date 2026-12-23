import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type Ref } from "react";
import { ArrowUp, Check, Copy, Hourglass, Search, Square } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { MAX_QUESTION } from "~/lib/ask/useAskChat";
import { cn } from "~/lib/utils";

// Pieces the watch page's Ask panel and the Ask search page both use.

/** Reveals streamed text a few characters per frame, so bursts read as typing. */
export function useSmoothText(text: string, live: boolean): string {
  const reduce = useReducedMotion();
  const [count, setCount] = useState(() => (live ? 0 : text.length));
  const textRef = useRef(text);
  textRef.current = text;
  const behind = count < text.length;

  useEffect(() => {
    if (reduce || (!live && !behind)) return;
    let raf = 0;
    const tick = () => {
      setCount((prev) => {
        const t = textRef.current;
        if (prev >= t.length) return prev;
        let next = Math.min(t.length, prev + Math.max(2, Math.ceil((t.length - prev) / 8)));
        const code = t.charCodeAt(next - 1);
        if (code >= 0xd800 && code <= 0xdbff && next < t.length) next++;
        return next;
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [live, behind, reduce]);

  return reduce ? text : text.slice(0, count);
}

export function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
        } catch {
          // Clipboard can be blocked; nothing useful to tell the viewer.
        }
      }}
      className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={copied ? "Copied" : "Copy answer"}
    >
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={copied ? "done" : "copy"}
          initial={{ scale: 0.6, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          exit={{ scale: 0.6, opacity: 0 }}
          transition={{ duration: 0.15 }}
          className="flex"
        >
          {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
        </motion.span>
      </AnimatePresence>
    </button>
  );
}

export function Dots() {
  return (
    <div className="flex h-5 items-center gap-1" role="status" aria-label="Answering">
      {[0, 1, 2].map((d) => (
        <motion.span
          key={d}
          className="size-1.5 rounded-full bg-muted-foreground/70"
          animate={{ opacity: [0.3, 1, 0.3], y: [0, -2, 0] }}
          transition={{ duration: 1.1, repeat: Infinity, delay: d * 0.16, ease: "easeInOut" }}
        />
      ))}
    </div>
  );
}

/** Seconds left of a wait the server guessed, never shown below one. */
function useSecondsLeft(seconds: number, at: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return Math.max(1, Math.ceil(seconds - (now - at) / 1000));
}

export function WaitLine({ text }: { text: string }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      role="status"
      className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
    >
      <Hourglass className="size-3.5 shrink-0" aria-hidden />
      <motion.span
        className="truncate"
        animate={{ opacity: [0.55, 1, 0.55] }}
        transition={{ duration: 1.4, repeat: Infinity, ease: "easeInOut" }}
      >
        {text}
      </motion.span>
    </motion.div>
  );
}

export function QueueLine({ seconds, at }: { seconds: number; at: number }) {
  const left = useSecondsLeft(seconds, at);
  return <WaitLine text={`Lots of people are asking. You're in line, about ${left}s`} />;
}

export function LookupLine({ query, active }: { query: string; active: boolean }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      className="mb-2 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
    >
      <Search className="size-3.5 shrink-0" aria-hidden />
      <motion.span
        className="truncate"
        animate={active ? { opacity: [0.55, 1, 0.55] } : { opacity: 1 }}
        transition={active ? { duration: 1.4, repeat: Infinity, ease: "easeInOut" } : { duration: 0.2 }}
      >
        {active ? "Looking up" : "Looked up"} “{query}” on Wikipedia
      </motion.span>
    </motion.div>
  );
}

const EASE = [0.2, 0, 0, 1] as const;

interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  /** Sends what is written, or stops the answer while one is arriving. */
  onSubmit: () => void;
  pending: boolean;
  placeholder: string;
  inputRef?: Ref<HTMLTextAreaElement>;
  className?: string;
}

/** The question box: Enter sends, Shift and Enter adds a line, and the button stops a running answer. */
export function Composer({ value, onChange, onSubmit, pending, placeholder, inputRef, className }: ComposerProps) {
  const reduce = useReducedMotion();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSubmit();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!pending) onSubmit();
    }
  };
  return (
    <form
      onSubmit={submit}
      className={cn(
        "flex items-end gap-2 rounded-2xl border border-input bg-background py-1.5 pl-3.5 pr-1.5 transition-shadow focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/40 dark:bg-input/30",
        className,
      )}
    >
      <textarea
        ref={inputRef}
        value={value}
        onChange={(e) => onChange(e.target.value.slice(0, MAX_QUESTION))}
        onKeyDown={onKeyDown}
        rows={1}
        maxLength={MAX_QUESTION}
        placeholder={placeholder}
        aria-label="Your question"
        className="field-sizing-content max-h-32 min-h-8 flex-1 resize-none bg-transparent py-1.5 text-base leading-5 outline-none placeholder:text-muted-foreground md:text-sm"
      />
      <motion.button
        type="submit"
        whileTap={reduce ? undefined : { scale: 0.88 }}
        disabled={!pending && !value.trim()}
        aria-label={pending ? "Stop answering" : "Send question"}
        className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
      >
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.span
            key={pending ? "stop" : "send"}
            initial={{ scale: 0.5, opacity: 0, rotate: pending ? -45 : 45 }}
            animate={{ scale: 1, opacity: 1, rotate: 0 }}
            exit={{ scale: 0.5, opacity: 0 }}
            transition={{ duration: 0.18, ease: EASE }}
            className="flex"
          >
            {pending ? <Square className="size-3 fill-current" aria-hidden /> : <ArrowUp className="size-4" aria-hidden />}
          </motion.span>
        </AnimatePresence>
      </motion.button>
    </form>
  );
}
