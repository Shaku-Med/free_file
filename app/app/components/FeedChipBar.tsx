import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useSidebar } from "~/components/ui/sidebar";
import { cn } from "~/lib/utils";

type Props = {
  /** null while the list is still loading. */
  chips: readonly string[] | null;
  value: string | null;
  onChange: (value: string | null) => void;
  /** Sits before "All", like the link over to Posts. */
  leading?: ReactNode;
};

const PLACEHOLDER_CHIPS = 7;

/** One chip's look (app.css .chip-glass); the outline is inset so the row can't clip it. */
const CHIP =
  "chip-glass flex h-8 shrink-0 items-center whitespace-nowrap rounded-lg text-sm font-medium text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

/**
 * The feed's tag bar. It sticks under the navbar while the feed scrolls, on
 * the navbar's own surface so the two read as one header.
 */
export default function FeedChipBar({ chips, value, onChange, leading }: Props) {
  const { state, isMobile } = useSidebar();
  const onCard = !isMobile && state === "expanded";
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });

  const measure = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [measure, chips]);

  const scrollByPage = (dir: -1 | 1) => {
    const el = scrollerRef.current;
    el?.scrollBy({ left: dir * el.clientWidth * 0.7, behavior: "smooth" });
  };

  // A picked chip stays on the bar even if a newer list left it out.
  const list = chips && value && !chips.includes(value) ? [value, ...chips] : chips;
  // Solid under the arrow itself, so no chip text shows through its glass.
  const fade = onCard ? "from-card via-card" : "from-background via-background";

  return (
    <div
      className={cn(
        "feed-chip-bar app_bleed sticky top-[var(--app-top-nav-h,3.5rem)] z-[var(--z-feed-chips)] mb-3 py-3 backdrop-blur-md",
        onCard
          ? "bg-card/90 supports-[backdrop-filter]:bg-card/75"
          : "bg-background/90 supports-[backdrop-filter]:bg-background/75",
      )}
    >
      <div className="relative">
        <div
          ref={scrollerRef}
          onScroll={measure}
          role="group"
          aria-label="Filter the feed"
          className="no-scrollbar flex gap-3 overflow-x-auto"
        >
          {leading}
          <Chip active={value === null} onClick={() => onChange(null)}>
            All
          </Chip>
          {list
            ? list.map((label) => (
                <Chip key={label} active={value === label} onClick={() => onChange(label)}>
                  {label}
                </Chip>
              ))
            : Array.from({ length: PLACEHOLDER_CHIPS }, (_, i) => (
                <span key={i} aria-hidden className="chip-glass h-8 w-20 shrink-0 animate-pulse rounded-lg" />
              ))}
        </div>
        {edges.left ? <EdgeButton side="left" fade={fade} onClick={() => scrollByPage(-1)} /> : null}
        {edges.right ? <EdgeButton side="right" fade={fade} onClick={() => scrollByPage(1)} /> : null}
      </div>
    </div>
  );
}

/** A chip that goes somewhere instead of filtering, like Posts. */
export function ChipLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} prefetch="intent" className={cn(CHIP, "gap-1.5 px-3")}>
      {children}
    </Link>
  );
}

export function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(CHIP, "px-3")}
    >
      {children}
    </button>
  );
}

function EdgeButton({ side, fade, onClick }: { side: "left" | "right"; fade: string; onClick: () => void }) {
  const Icon = side === "left" ? ChevronLeft : ChevronRight;
  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-y-0 hidden w-20 items-center via-55% to-transparent pointer-fine:flex",
        side === "left" ? "left-0 bg-gradient-to-r" : "right-0 justify-end bg-gradient-to-l",
        fade,
      )}
    >
      <button
        type="button"
        onClick={onClick}
        aria-label={side === "left" ? "Show earlier tags" : "Show more tags"}
        className="chip-glass pointer-events-auto flex size-8 items-center justify-center rounded-full text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        <Icon className="size-5" aria-hidden />
      </button>
    </div>
  );
}
