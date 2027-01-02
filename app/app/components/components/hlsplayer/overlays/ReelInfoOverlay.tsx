import type { ReactNode, Ref, RefObject } from "react";
import { useEffect, useRef, useState } from "react";
import { isMobile } from "react-device-detect";
import { cn } from "~/lib/utils";
import { usePlayerContext } from "../PlayerContext";

/** Fallback when ControlBar hasn't measured yet (reels only have the seek strip below). */
function fallbackReelInfoBottom(mobileLayout: boolean): string {
  return mobileLayout
    ? "1.375rem"
    : "3rem";
}

function usePlayerMobileLayout(): boolean {
  const [mobileLayout, setMobileLayout] = useState(isMobile);

  useEffect(() => {
    const mql = window.matchMedia("(max-width: 767px)");
    const update = () => setMobileLayout(isMobile || mql.matches);
    update();
    mql.addEventListener("change", update);
    return () => mql.removeEventListener("change", update);
  }, []);

  return mobileLayout;
}

/**
 * How far up from the player's bottom edge the reel info reaches, so captions
 * can sit above the creator's name instead of on it. 0 while the info is
 * hidden.
 */
export function useReelInfoReserve(
  containerRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [reservePx, setReservePx] = useState(0);

  useEffect(() => {
    const content = contentRef.current;
    const box = containerRef.current;
    if (!enabled || !content || !box) {
      setReservePx(0);
      return;
    }
    const measure = () => {
      const info = content.firstElementChild?.getBoundingClientRect();
      setReservePx(
        info && info.height > 0
          ? Math.max(0, Math.round(box.getBoundingClientRect().bottom - info.top))
          : 0,
      );
    };
    // The overlay slides when the seek strip settles, which moves it without resizing it.
    const onTransitionEnd = (e: TransitionEvent) => {
      if (e.target === content.parentElement) measure();
    };
    const ro = new ResizeObserver(measure);
    ro.observe(content);
    ro.observe(box);
    box.addEventListener("transitionend", onTransitionEnd);
    measure();
    return () => {
      ro.disconnect();
      box.removeEventListener("transitionend", onTransitionEnd);
    };
  }, [containerRef, enabled]);

  return { contentRef, reservePx };
}

export interface ReelInfoOverlayProps {
  children: ReactNode;
  /** Leave room for the TikTok-style action rail on narrow viewports. */
  reserveActionRail?: boolean;
  className?: string;
  contentRef?: Ref<HTMLDivElement>;
}

/**
 * Reel metadata layer inside the player — sits just above the seek strip.
 * Reel chrome lives at the top of the player now, so this never lifts.
 */
export function ReelInfoOverlay({
  children,
  reserveActionRail = true,
  className,
  contentRef,
}: ReelInfoOverlayProps) {
  const { reelEmbedAutoHide, reelChromeBottomReservePx } = usePlayerContext();
  const mobileLayout = usePlayerMobileLayout();

  // The reel page lets the video run under the tab bar; the caption stays above it.
  const above =
    reelEmbedAutoHide && reelChromeBottomReservePx > 0
      ? `${reelChromeBottomReservePx}px`
      : fallbackReelInfoBottom(mobileLayout);
  const bottom = `calc(${above} + var(--reel-bottom-inset, 0px))`;

  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-x-0 z-[29] max-w-full transition-[bottom] duration-300 ease-out",
        reserveActionRail && "pr-14 lg:right-auto lg:w-[26rem] lg:max-w-[calc(100%-6rem)] lg:pr-0",
        className,
      )}
      style={{ bottom }}
    >
      {/* The shade runs from the frame's bottom to just above the text, however
          long the caption, so white text stays readable over a light letterbox. */}
      <div
        aria-hidden
        className="absolute inset-x-0 -top-12 -z-10 lg:hidden"
        style={{
          bottom: `calc(-1 * ${bottom})`,
          backgroundImage: "linear-gradient(to top, rgb(0 0 0 / 0.95), rgb(0 0 0 / 0.6) calc(100% - 3rem), transparent)",
        }}
      />
      {/* On desktop the text sits in the corner, over the glow or a wide video, so its shade fades out every way. */}
      <div
        aria-hidden
        className="absolute -inset-x-16 -bottom-28 -top-16 -z-10 hidden lg:block"
        style={{ backgroundImage: "radial-gradient(closest-side, rgb(0 0 0 / 0.5), rgb(0 0 0 / 0.28) 55%, transparent)" }}
      />
      <div ref={contentRef} className="pointer-events-auto px-3 lg:px-5 lg:pb-2">{children}</div>
    </div>
  );
}
