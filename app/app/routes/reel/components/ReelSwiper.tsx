import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Swiper, SwiperSlide } from "swiper/react";
import { Keyboard, Mousewheel, Virtual } from "swiper/modules";
import type { Swiper as SwiperType } from "swiper";
import { ChevronDown, ChevronUp } from "lucide-react";
import "swiper/css";

import { isIOS } from "react-device-detect";

import { cn } from "~/lib/utils";
import { reelShouldPreloadHls, swiperRealIndex } from "~/lib/feed/reelSlidePreload";
import { PipReelItem, reelAskable, type ReelAmbienceInfo } from "~/routes/pip/components/PipReelItem";
import type { FileType } from "~/lib/types";

/** What the page knows about the reel on screen. */
export interface ActiveReelInfo {
  fileId: string;
  ownerId?: string;
  ownerUsername?: string;
  categories?: string[];
  uniqueId?: string;
  createdAt?: string | null;
  isAdult?: boolean;
  askable?: boolean;
  duration?: number;
  commentCount: number;
  /** Index in the deck. */
  position: number;
  pool?: string;
}

interface ReelSwiperProps {
  items: FileType[];
  onEndReached?: () => void;
  /** When false, do not request another page. */
  hasMore?: boolean;
  /** Parent sets true while `/api/reel-feed` append is in flight (clears in-flight guard when false). */
  isLoadingMore?: boolean;
  userActions?: { likedFileIds: string[]; dislikedFileIds: string[] };
  /** Full-page reel: the active reel's loaded cover image, for the glow behind the page. */
  onReelCover?: (src: string) => void;
  /** Full-page reel: active slide's live video for the shared page ambience. */
  onActiveAmbience?: (info: ReelAmbienceInfo) => void;
  /** Full-page reel: the page owns one global comments panel; the rail toggles it. */
  commentsOpen?: boolean;
  onCommentsOpenChange?: (open: boolean) => void;
  /** Full-page reel: the page's one Ask panel, toggled from the active reel's rail. */
  askOpen?: boolean;
  onAskOpenChange?: (open: boolean) => void;
  /**
   * Full-page reel: reports the active reel's identity the INSTANT the slide
   * changes (by index, not waiting on the video element) so the global comments
   * panel follows swipes immediately and the page can steer the feed toward
   * what was just watched.
   */
  onActiveItemChange?: (info: ActiveReelInfo) => void;
}

/** Prefetch the next API page when this many swipes from the last slide. */
const PREFETCH_WHEN_SWIPES_REMAINING = 2;

/**
 * Keep HLS mounted for recently viewed reels so scrolling back does not cold-load again.
 * Kept small: each entry is a live hls.js instance + <video> decoder, and 20 of them piling
 * up made sustained scrolling stutter (and pressured mobile memory). 8 covers realistic
 * scroll-back without that cost.
 */
const MAX_STICKY_HLS_MOUNT = 8;
/**
 * iPhone Safari's media decoder pool only fits ~3-4 live pipelines. Active +
 * lookahead + sticky must stay under that, or after enough scrolling every
 * new slide's play() starves and "autoplay stops working". iOS therefore
 * runs 1 sticky + 1 lookahead (+ active = 3 pipelines max).
 */
const MAX_STICKY_HLS_MOUNT_IOS = 1;
const HLS_LOOKAHEAD_IOS = 1;
const HLS_LOOKAHEAD_DEFAULT = 2;

const POSITION_PILL_VISIBLE_MS = 2200;

/** Swipe-hint localStorage flag  shown once per browser. */
const SWIPE_HINT_KEY = "memories.reelSwipeHintSeen";
const SWIPE_HINT_AUTO_DISMISS_MS = 3000;

function shouldPrefetchNextPage(activeIndex: number, slideCount: number): boolean {
  if (slideCount <= 0) return false;
  const lastIndex = slideCount - 1;
  return lastIndex - activeIndex <= PREFETCH_WHEN_SWIPES_REMAINING;
}

/**
 * Detect pointer-fine environments so we only render desktop arrows where they make sense.
 * SSR-safe: defaults to `false` until the first client render.
 */
function useHasFinePointer(): boolean {
  const [hasFine, setHasFine] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(hover: hover) and (pointer: fine)");
    const update = () => setHasFine(mq.matches);
    update();
    mq.addEventListener?.("change", update);
    return () => mq.removeEventListener?.("change", update);
  }, []);
  return hasFine;
}

export const ReelSwiper = ({
  items,
  onEndReached,
  hasMore = true,
  isLoadingMore = false,
  userActions,
  onReelCover,
  onActiveAmbience,
  commentsOpen,
  onCommentsOpenChange,
  askOpen,
  onAskOpenChange,
  onActiveItemChange,
}: ReelSwiperProps) => {
  const likedKey = (userActions?.likedFileIds ?? [])
    .map((id) => String(id).toLowerCase())
    .sort()
    .join("|");
  const dislikedKey = (userActions?.dislikedFileIds ?? [])
    .map((id) => String(id).toLowerCase())
    .sort()
    .join("|");
  const userActionsStable = useMemo(
    () => userActions,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by sorted id strings
    [likedKey, dislikedKey],
  );

  const swiperRef = useRef<SwiperType | null>(null);
  /** Blocks double `onEndReached` until parent finishes the request (`isLoadingMore` goes false). */
  const loadRequestedRef = useRef(false);

  const hasFinePointer = useHasFinePointer();

  /** Nav state for desktop arrows + preload index. */
  const [activeIdx, setActiveIdx] = useState(0);
  const [canGoPrev, setCanGoPrev] = useState(false);
  const [canGoNext, setCanGoNext] = useState(items.length > 1 || hasMore);

  // Wrap last → first ONLY when the feed is exhausted. While more pages can
  // load, wrapping would yank the user back to reel #1 right as the next
  // page is fetching  which reads as "load more is broken".
  const rewindDeck = items.length > 1 && !hasMore;

  /** File ids that have been the active slide  stay pre-mounted when user swipes away (FIFO cap). */
  const [stickyHlsIds, setStickyHlsIds] = useState<string[]>([]);
  const stickyHlsSet = useMemo(() => new Set(stickyHlsIds), [stickyHlsIds]);

  /**
   * iOS: ONE page-owned <video> adopted by whichever slide is active. Safari
   * pins its "may play with sound" unlock to the ELEMENT, and per-slide
   * players remount on every swipe — so each swipe used to restart muted.
   * With a single element the first tap unlocks sound for the whole session.
   * Created post-mount (never during SSR/hydration), primed by the first
   * touch so even the first reel can start with sound.
   */
  const [sharedReelVideoEl, setSharedReelVideoEl] = useState<HTMLVideoElement | null>(null);
  useEffect(() => {
    if (!isIOS || typeof document === "undefined") return;
    const v = document.createElement("video");
    v.playsInline = true;
    v.setAttribute("playsinline", "");
    setSharedReelVideoEl(v);
    const prime = () => {
      // play() inside a gesture stamps the element's activation even when it
      // rejects for having no source yet. Harmless everywhere else.
      const p = v.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
      v.pause();
    };
    window.addEventListener("touchend", prime, { once: true, passive: true });
    return () => {
      window.removeEventListener("touchend", prime);
      setSharedReelVideoEl(null);
    };
  }, []);

  // Tell the page which reel is active the moment the index changes, so the
  // global comments panel switches reels without waiting on the video to mount.
  useEffect(() => {
    const f = items[activeIdx];
    if (!f || f.id == null || f.id === "") return;
    onActiveItemChange?.({
      fileId: String(f.id),
      ownerId: f.owner_id ?? undefined,
      ownerUsername: f.owner?.username ?? undefined,
      categories: Array.isArray(f.categories) ? (f.categories as string[]) : undefined,
      uniqueId: f.unique_id ?? undefined,
      createdAt: f.created_at ?? null,
      isAdult: Boolean(f.is_adult),
      askable: reelAskable(f),
      duration: typeof f.duration === "number" && f.duration > 0 ? f.duration : undefined,
      commentCount: Number(f.comment_count) || 0,
      position: activeIdx,
      pool: f.pool ?? undefined,
    });
  }, [activeIdx, items, onActiveItemChange]);

  useEffect(() => {
    const id = items[activeIdx]?.id;
    if (id == null || id === "") return;
    const s = String(id);
    const cap = isIOS ? MAX_STICKY_HLS_MOUNT_IOS : MAX_STICKY_HLS_MOUNT;
    setStickyHlsIds((prev) => {
      if (prev.includes(s)) return prev.length > cap ? prev.slice(-cap) : prev;
      const next = [...prev, s];
      return next.length > cap ? next.slice(-cap) : next;
    });
  }, [activeIdx, items]);

  /** One-time swipe hint. */
  const [showHint, setShowHint] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const seen = window.localStorage.getItem(SWIPE_HINT_KEY);
      if (!seen && items.length > 1) setShowHint(true);
    } catch {
      // storage blocked  skip the hint rather than risk throwing
    }
  }, [items.length]);

  const dismissHint = useCallback(() => {
    setShowHint(false);
    try {
      window.localStorage.setItem(SWIPE_HINT_KEY, "1");
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    if (!showHint) return;
    const t = window.setTimeout(() => dismissHint(), SWIPE_HINT_AUTO_DISMISS_MS);
    return () => window.clearTimeout(t);
  }, [showHint, dismissHint]);

  /** Position pill visibility  show briefly after each navigation, then fade out. */
  const [pillVisible, setPillVisible] = useState(false);
  const pillTimerRef = useRef<number | null>(null);
  const flashPill = useCallback(() => {
    setPillVisible(true);
    if (pillTimerRef.current) window.clearTimeout(pillTimerRef.current);
    pillTimerRef.current = window.setTimeout(
      () => setPillVisible(false),
      POSITION_PILL_VISIBLE_MS,
    );
  }, []);
  useEffect(
    () => () => {
      if (pillTimerRef.current) window.clearTimeout(pillTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    if (!isLoadingMore) loadRequestedRef.current = false;
  }, [isLoadingMore]);

  const requestMore = useCallback(() => {
    if (!onEndReached || !hasMore || isLoadingMore || loadRequestedRef.current) return;
    loadRequestedRef.current = true;
    onEndReached();
  }, [onEndReached, hasMore, isLoadingMore]);

  const maybePrefetch = useCallback(
    (swiper: SwiperType) => {
      if (!hasMore || isLoadingMore) return;
      if (shouldPrefetchNextPage(swiperRealIndex(swiper), items.length)) requestMore();
    },
    [hasMore, isLoadingMore, items.length, requestMore],
  );

  const syncNavState = useCallback(
    (swiper: SwiperType) => {
      const idx = swiperRealIndex(swiper);
      setActiveIdx(idx);
      if (rewindDeck) {
        // `rewind` wraps first ↔ last; keep arrows available for the whole deck.
        setCanGoPrev(true);
        setCanGoNext(true);
      } else {
        setCanGoPrev(!swiper.isBeginning);
        setCanGoNext(!swiper.isEnd || hasMore);
      }
    },
    [hasMore, rewindDeck],
  );

  const handleSlideChangeTransitionStart = useCallback(
    (swiper: SwiperType) => {
      maybePrefetch(swiper);
      if (showHint) dismissHint();
    },
    [dismissHint, maybePrefetch, showHint],
  );

  const handleSlideChange = useCallback(
    (swiper: SwiperType) => {
      maybePrefetch(swiper);
      syncNavState(swiper);
    },
    [maybePrefetch, syncNavState],
  );

  /** Short feeds: prefetch if we already start near the end. */
  useEffect(() => {
    if (items.length === 0 || !hasMore) return;
    const s = swiperRef.current;
    const idx = s ? swiperRealIndex(s) : 0;
    if (shouldPrefetchNextPage(idx, items.length)) requestMore();
  }, [items.length, hasMore, requestMore]);

  /** After appends, recalc slide sizes (layout + fixed chrome) and re-sync nav state. */
  useEffect(() => {
    const s = swiperRef.current;
    if (!s) return;
    const id = requestAnimationFrame(() => {
      s.update();
      syncNavState(s);
    });
    return () => cancelAnimationFrame(id);
  }, [items.length, syncNavState]);

  const goPrev = useCallback(() => {
    swiperRef.current?.slidePrev();
  }, []);
  const goNext = useCallback(() => {
    swiperRef.current?.slideNext();
  }, []);

  /**
   * Extra keyboard shortcuts on top of Swiper's built-in ↑/↓:
   *   J = next, K = previous (YouTube / TikTok muscle memory).
   * Skip when user is typing in an input / textarea / contentEditable.
   */
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          target.isContentEditable
        ) {
          return;
        }
      }
      if (e.key === "j" || e.key === "J") {
        e.preventDefault();
        goNext();
      } else if (e.key === "k" || e.key === "K") {
        e.preventDefault();
        goPrev();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [goNext, goPrev]);

  if (items.length === 0) {
    return null;
  }

  return (
    <div
      className={cn(
        "relative isolate h-[var(--reel-h)] max-h-[var(--reel-h)] min-h-0 overflow-hidden bg-transparent",
        "mx-auto w-full reel-column",
        "touch-pan-y",
      )}
    >
      {/*
        Transform-mode Swiper (NOT cssMode)  the user reported scroll being stuck in cssMode,
        which is expected because cssMode relies on native scroll-snap and conflicts with the
        nested <video> + overlay chrome. Overlays that must not swipe (Actions rail) use
        `swiper-no-swiping`; everything else forwards touches to Swiper.
      */}
      <Swiper
        onSwiper={(s) => {
          swiperRef.current = s;
          syncNavState(s);
        }}
        onSlideChangeTransitionStart={handleSlideChangeTransitionStart}
        onSlideChange={handleSlideChange}
        onReachEnd={() => requestMore()}
        onTouchStart={() => {
          if (showHint) dismissHint();
        }}
        modules={[Keyboard, Mousewheel, Virtual]}
        direction="vertical"
        slidesPerView={1}
        spaceBetween={0}
        rewind={rewindDeck}
        // Virtual slides: only the active reel and a couple of neighbors exist in
        // the DOM. Without this every reel ever scrolled stays mounted (slide +
        // chrome + decoded poster), and long sessions blow past mobile Safari's
        // memory ceiling - the "reels crash my iPhone" bug. iOS keeps the window
        // tightest; desktop gets one extra so the sticky hls cache stays useful.
        virtual={{
          enabled: true,
          addSlidesBefore: isIOS ? 1 : 2,
          addSlidesAfter: isIOS ? 1 : 2,
        }}
        watchSlidesProgress
        speed={300}
        // Gesture tuning  feels like TikTok, not like a desktop carousel.
        // Lower threshold + higher touchRatio make the slide track the finger
        // sooner and 1:1-ish, which kills the "stiff" feel; a slightly shorter
        // long-swipe ratio lets a small flick commit to the next reel.
        threshold={4}
        touchRatio={1.25}
        longSwipes
        longSwipesMs={180}
        longSwipesRatio={0.15}
        shortSwipes
        followFinger
        resistanceRatio={0.2}
        preventInteractionOnTransition={false}
        // Don't preventDefault on touchstart so native video controls (seek, etc.) keep working.
        touchStartPreventDefault={false}
        touchReleaseOnEdges
        // Wheel + keyboard for desktop.
        mousewheel={{ forceToAxis: true, thresholdDelta: 20, sensitivity: 1, releaseOnEdges: true }}
        keyboard={{ enabled: true, onlyInViewport: true }}
        className="h-full w-full max-h-[var(--reel-h)] touch-pan-y"
        role="listbox"
        aria-label="Reels"
      >
        {items.map((file, slideIndex) => (
          <SwiperSlide
            key={`${String(file.id)}-${slideIndex}`}
            virtualIndex={slideIndex}
            className="!h-full !max-h-[var(--reel-h)] !w-full shrink-0"
          >
            {({ isActive }) => (
              <div
                className="h-full max-h-[var(--reel-h)] w-full min-h-0 touch-pan-y"
                role="option"
                aria-selected={isActive}
              >
                <PipReelItem
                  file={file}
                  isActive={isActive}
                  showChrome={isActive}
                  userActions={userActionsStable}
                  variant="page"
                  sharedVideoEl={sharedReelVideoEl}
                  loadHlsPlayer={
                    // Shared-element mode: the item itself gates on isActive
                    // (one element can't be adopted twice), so lookahead and
                    // sticky mounts are meaningless — neighbors show posters.
                    sharedReelVideoEl
                      ? true
                      : reelShouldPreloadHls(
                          slideIndex,
                          activeIdx,
                          items.length,
                          rewindDeck,
                          isIOS ? HLS_LOOKAHEAD_IOS : HLS_LOOKAHEAD_DEFAULT,
                        ) || stickyHlsSet.has(String(file.id))
                  }
                  onReelCover={onReelCover}
                  onActiveAmbience={onActiveAmbience}
                  commentsOpen={commentsOpen}
                  onCommentsOpenChange={onCommentsOpenChange}
                  askOpen={askOpen}
                  onAskOpenChange={onAskOpenChange}
                  className="min-h-0 flex-1"
                />
              </div>
            )}
          </SwiperSlide>
        ))}
      </Swiper>

      {/* Desktop prev / next, above the reel's own actions. Large screens only. */}
      {hasFinePointer && (
        <div
          className={cn(
            "absolute right-4 top-[calc(var(--app-top-nav-h,0px)+0.5rem)] z-30 hidden flex-col gap-3 lg:flex",
          )}
        >
          <button
            type="button"
            onClick={goPrev}
            disabled={!canGoPrev}
            aria-label="Previous reel"
            className={cn(
              "group inline-flex size-11 items-center justify-center rounded-full",
              "bg-white/10 text-white transition-colors duration-200 hover:bg-white/20 active:bg-white/25",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70",
              canGoPrev ? "" : "pointer-events-none opacity-0",
            )}
          >
            <ChevronUp className="size-5" aria-hidden />
          </button>
          <button
            type="button"
            onClick={goNext}
            disabled={!canGoNext}
            aria-label="Next reel"
            className={cn(
              "group inline-flex size-11 items-center justify-center rounded-full",
              "bg-white/10 text-white transition-colors duration-200 hover:bg-white/20 active:bg-white/25",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70",
              canGoNext ? "" : "pointer-events-none opacity-0",
            )}
          >
            <ChevronDown className="size-5" aria-hidden />
          </button>
        </div>
      )}

      {/* First-visit swipe hint  arrow + text, auto-dismisses on first swipe or after 3s. */}
      {showHint && (
        <div
          className={cn(
            "pointer-events-none absolute inset-x-0 bottom-[calc(max(7rem,calc(6rem+env(safe-area-inset-bottom,0px)))+var(--reel-bottom-inset,0px))] z-30",
            "flex flex-col items-center gap-2 text-white/90",
            "animate-[reelHintFade_3s_ease-in-out_forwards]",
          )}
          aria-hidden
        >
          <div className="reel-hint-chevron rounded-full border border-white/15 bg-black/50 p-2 backdrop-blur-sm">
            <ChevronUp className="h-5 w-5" aria-hidden />
          </div>
          <span className="rounded-full border border-white/20 bg-black/60 px-3 py-1.5 text-xs font-medium backdrop-blur-sm">
            Swipe up for the next reel
          </span>
        </div>
      )}

    </div>
  );
};
