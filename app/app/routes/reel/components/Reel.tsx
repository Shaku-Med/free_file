import { useEffect, useState, useCallback, useLayoutEffect, useRef } from "react";
import { Link } from "react-router";
import { RotateCw, X } from "lucide-react";
import { useFileContext } from "~/lib/Context/Context";
import { useSidebar } from "~/components/ui/sidebar";
import { ReelSwiper } from "~/routes/reel/components/ReelSwiper";
import type { ReelAmbienceInfo } from "~/routes/pip/components/PipReelItem";
import Ambience from "~/components/accessories/CanvasGradient/Ambience";
import CommentSection from "~/routes/Dynamic/components/Comments/CommentSection";
import AskPanel from "~/routes/Dynamic/components/AskPanel";
import { NativeSheet, NativeSheetContent } from "~/components/ui/native-sheet";
import type { FileType } from "~/lib/types";
import { newReelFeedSeed } from "~/lib/feed/reelFeedSeed";
import { personalizationService } from "~/lib/Services/PersonalizationService";
import { useRateLimit } from "~/lib/hooks/useRateLimit";
import { useCloseOnTimestampSeek } from "~/lib/hooks/useCloseOnTimestampSeek";
import { cn } from "~/lib/utils";
import type { ReelProfileContext } from "~/lib/reel/reelProfileContext";
import { setReelFeedMode, useReelFeedMode } from "~/lib/reel/reelChrome";
import { ReelFullscreenProvider, useReelFullscreenState } from "~/lib/reel/reelFullscreen";
import { useStageLightsOn, useStageLightsSlot } from "~/components/components/hlsplayer/overlays/stageLightsStore";

/**
 * Poster/thumbnail palette → soft radial washes (same hex source as `ImageLoad` / player poster).
 * Base page color remains shadcn `bg-zinc-950` on a sibling layer.
 */
function hexToRgba(hex: string, alpha: number): string {
  const raw = hex.replace("#", "").trim();
  if (raw.length !== 6 || !/^[0-9a-fA-F]{6}$/.test(raw)) {
    return `rgba(24,24,27,${alpha})`;
  }
  const n = parseInt(raw, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r},${g},${b},${alpha})`;
}

function reelPosterBackdropImage(colors: string[]): string | undefined {
  const list = colors.filter(Boolean).slice(0, 6);
  if (list.length === 0) return undefined;
  const spots = ["18% 42%", "50% 52%", "82% 42%", "34% 68%", "66% 34%"];
  const count = Math.min(spots.length, Math.max(3, list.length));
  const layers: string[] = [];
  for (let i = 0; i < count; i++) {
    const col = list[i % list.length];
    const a0 = 0.42 - i * 0.055;
    layers.push(
      `radial-gradient(ellipse 88% 74% at ${spots[i]}, ${hexToRgba(col, Math.max(0.14, a0))} 0%, ${hexToRgba(col, 0.1)} 48%, transparent 74%)`,
    );
  }
  return layers.join(", ");
}

/**
 * Dual masks (intersect): radial blob + wide horizontal feather so the ~600px glow never reads
 * as a clipped rectangle; horizontal mask uses wide side fades (~18–22% each side).
 */
const REEL_AMB_MASKHorizontal = `linear-gradient(90deg,
  transparent 0%,
  rgba(0,0,0,0.08) 7%,
  rgba(0,0,0,0.28) 14%,
  rgba(0,0,0,0.55) 20%,
  rgba(0,0,0,0.8) 26%,
  rgba(0,0,0,0.95) 32%,
  rgba(0,0,0,1) 40%,
  rgba(0,0,0,1) 60%,
  rgba(0,0,0,0.95) 68%,
  rgba(0,0,0,0.8) 74%,
  rgba(0,0,0,0.55) 80%,
  rgba(0,0,0,0.28) 86%,
  rgba(0,0,0,0.08) 93%,
  transparent 100%)`;

const REEL_AMB_MASKRadial = `radial-gradient(ellipse 118% 98% at 50% 50%,
  rgba(0,0,0,0.94) 0%,
  rgba(0,0,0,0.7) 28%,
  rgba(0,0,0,0.42) 50%,
  rgba(0,0,0,0.18) 68%,
  rgba(0,0,0,0.06) 82%,
  rgba(0,0,0,0.02) 91%,
  transparent 100%)`;

/** Swiped away sooner than this, a reel was skipped: too quick to have watched it. */
const SKIP_MS = 2000;
/** Stayed this long, or for most of a shorter reel, and it was watched through. */
const WATCHED_MS = 15_000;
const WATCHED_SHARE = 0.8;

/** Null where the browser has no randomUUID (plain http); events then go unsessioned. */
function newSessionId(): string | null {
  try {
    return crypto.randomUUID();
  } catch {
    return null;
  }
}

interface ReelProps {
  initialItems?: FileType[];
  /** SSR / `/reel/:uniqueId` loader: viewer like & dislike ids (lowercased UUID strings). */
  initialUserActions?: { likedFileIds: string[]; dislikedFileIds: string[] };
  /** From `/reel/:uniqueId/:ownerUsername` — queue that creator's reels before the global feed. */
  profileReelContext?: ReelProfileContext | null;
}

const Reel = ({ initialItems: routeItems, initialUserActions, profileReelContext = null }: ReelProps) => {
  const { userId, playerSettings } = useFileContext();
  // Following starts from the viewer's subscriptions, so a reel opened by link doesn't lead it.
  const feedMode = useReelFeedMode();
  const following = feedMode === "following";
  const initialItems = following ? undefined : routeItems;
  const followingCursorRef = useRef(0);
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const { isMobile: sidebarIsSheet, state: sidebarState } = useSidebar();
  const fullscreen = useReelFullscreenState();
  const sidebarInset = sidebarIsSheet || fullscreen.active
    ? "0px"
    : sidebarState === "expanded"
      ? "var(--sidebar-width)"
      : "var(--sidebar-width-icon)";
  const [items, setItems] = useState<FileType[]>(initialItems || []);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [initialLoadDone, setInitialLoadDone] = useState(false);
  const [userActions, setUserActions] = useState<{ likedFileIds: string[]; dislikedFileIds: string[] }>(() => ({
    likedFileIds: [...(initialUserActions?.likedFileIds ?? [])],
    dislikedFileIds: [...(initialUserActions?.dislikedFileIds ?? [])],
  }));
  const shownIdsRef = useRef<Set<string>>(new Set());
  const feedSeedRef = useRef<string>(newReelFeedSeed());
  /** Reels the viewer has scrolled through this session (last = most recently left). */
  const watchedReelIdsRef = useRef<string[]>([]);
  /** Of those, the ones watched through and the ones skipped; they steer the next page. */
  const sessionLikedRef = useRef<string[]>([]);
  const sessionSkippedRef = useRef<string[]>([]);
  /** Active reel + categories; updated on each swipe for session steering. */
  const prevReelRef = useRef<{
    fileId: string;
    categories?: string[];
    ownerId?: string;
    /** Seconds, when known. */
    duration?: number;
    position: number;
    pool: string;
    enteredAt: number;
  } | null>(null);
  /** Watch signals waiting to be flushed to /api/watch-signals (signed-in only). */
  const pendingSignalsRef = useRef<
    Array<{
      fileId: string;
      ownerId?: string;
      categories?: string[];
      dwellMs: number;
      position: number;
      pool: string;
    }>
  >([]);
  /** Groups this visit's watch events, so the feed health page can measure sessions. */
  const sessionIdRef = useRef<string | null>(newSessionId());
  /** Skip duplicate `loadFeed(false)` for the same `initialItems` snapshot (loadFeed identity changes often). */
  const initialFeedKeyRef = useRef<string | null>(null);
  /** Invalidate in-flight fetches after navigation / reset so stale responses cannot clobber state. */
  const feedGenerationRef = useRef(0);
  const itemsRef = useRef<FileType[]>(initialItems || []);
  itemsRef.current = items;
  const profileReelContextRef = useRef<ReelProfileContext | null>(profileReelContext);
  const profileCursorRef = useRef(0);
  const profileExhaustedRef = useRef(!profileReelContext);

  const profileContextKey = profileReelContext
    ? `${profileReelContext.userId}:${profileReelContext.username}`
    : "__none__";

  const initialItemsKey =
    `${feedMode}|${profileContextKey}|` +
    ((initialItems ?? [])
      .map((f) => (f.id ? String(f.id) : f.unique_id ?? ""))
      .join("|") || "__empty__");

  useLayoutEffect(() => {
    feedGenerationRef.current += 1;
    const seed = initialItems ?? [];
    setItems(seed);
    itemsRef.current = seed;
    setHasMore(true);
    setInitialLoadDone(false);
    setIsLoadingMore(false);
    shownIdsRef.current.clear();
    initialFeedKeyRef.current = null;
    profileReelContextRef.current = profileReelContext;
    profileCursorRef.current = 0;
    profileExhaustedRef.current = !profileReelContext;
    followingCursorRef.current = 0;
    setNeedsSignIn(false);
    for (const f of seed) {
      if (f.id) shownIdsRef.current.add(String(f.id));
    }
    setUserActions({
      likedFileIds: [...(initialUserActions?.likedFileIds ?? [])],
      dislikedFileIds: [...(initialUserActions?.dislikedFileIds ?? [])],
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `initialItemsKey` is the navigation identity; props match that render.
  }, [initialItemsKey]);

  useEffect(() => {
    const container = document.getElementById("scroll_container");
    if (!container) return;

    const previousOverflowY = container.style.overflowY;
    container.style.overflowY = "hidden";

    return () => {
      container.style.overflowY = previousOverflowY;
    };
  }, []);

  const loadFeed = useCallback(
    async (append: boolean) => {
      // Only block concurrent appends. Initial loads must run even if a previous append is in flight
      // (e.g. route change), otherwise the feed never hydrates.
      if (append && isLoadingMore) return;
      if (append && !userId) return;
      if (!append && initialFeedKeyRef.current === initialItemsKey) return;

      const generation = feedGenerationRef.current;

      try {
        if (append) {
          setIsLoadingMore(true);
          // Keep the exclude window at the server cap (500) — trimming further
          // lets already-shown reels re-enter the feed.
          if (shownIdsRef.current.size > 500) {
            shownIdsRef.current = new Set(Array.from(shownIdsRef.current).slice(-500));
          }
        }

        feedSeedRef.current = newReelFeedSeed();
        const params = new URLSearchParams();
        params.set("seed", feedSeedRef.current);
        if (shownIdsRef.current.size > 0) {
          // Most recent 500 shown ids — the server hard-excludes these.
          params.set("exclude_ids", JSON.stringify(Array.from(shownIdsRef.current).slice(-500)));
        }
        const sessionCats = following ? [] : personalizationService.getSessionCategories();
        if (sessionCats.length > 0) {
          params.set("session_cats", JSON.stringify(sessionCats));
        }
        const watchedReelIds = watchedReelIdsRef.current;
        if (!following && watchedReelIds.length > 0) {
          params.set("watched_ids", JSON.stringify(watchedReelIds.slice(-50)));
        }
        if (!following && sessionLikedRef.current.length > 0) {
          params.set("session_liked", JSON.stringify(sessionLikedRef.current));
        }
        if (!following && sessionSkippedRef.current.length > 0) {
          params.set("session_skipped", JSON.stringify(sessionSkippedRef.current));
        }
        if (following) {
          params.set("feed", "following");
          params.set("following_cursor_pos", String(followingCursorRef.current));
        }

        const profileCtx = following ? null : profileReelContextRef.current;
        if (profileCtx && !profileExhaustedRef.current) {
          params.set("profile_user_id", profileCtx.userId);
          params.set("profile_cursor_pos", String(profileCursorRef.current));
        } else if (profileCtx && profileExhaustedRef.current) {
          params.set("profile_user_id", profileCtx.userId);
          params.set("profile_exhausted", "1");
        }

        const contextFileId = (() => {
          if (following) return null;
          if (profileCtx && !profileExhaustedRef.current) return null;
          if (append) {
            // More like the last reel they watched through. The last one loaded
            // is still ahead of them, so it says nothing about what they want.
            const liked = sessionLikedRef.current;
            return liked.length > 0 ? liked[liked.length - 1] : null;
          }
          const seed = initialItems?.[0];
          if (seed?.id) return String(seed.id).toLowerCase();
          const lastWatched = watchedReelIdsRef.current;
          if (lastWatched.length > 0) return lastWatched[lastWatched.length - 1];
          return null;
        })();
        if (contextFileId && /^[0-9a-f-]{36}$/i.test(contextFileId)) {
          params.set("context_file_id", contextFileId);
        }

        const response = await fetch(`/api/reel-feed?${params}`, {
          headers: { Accept: "application/json" },
          credentials: "include",
        });

        if (!response.ok) {
          if (generation !== feedGenerationRef.current) return;
          setHasMore(false);
          if (!append) setInitialLoadDone(true);
          return;
        }

        const data = await response.json();
        if (generation !== feedGenerationRef.current) return;
        const incoming: FileType[] = Array.isArray(data.data) ? data.data : [];

        if (data.profile_exhausted === true) {
          profileExhaustedRef.current = true;
        }
        if (typeof data.following_next_cursor === "number" && Number.isFinite(data.following_next_cursor)) {
          followingCursorRef.current = data.following_next_cursor;
        }
        if (data.needs_sign_in === true) setNeedsSignIn(true);
        if (typeof data.profile_next_cursor === "number" && Number.isFinite(data.profile_next_cursor)) {
          profileCursorRef.current = data.profile_next_cursor;
        }

        if (incoming.length > 0) {
          incoming.forEach((f) => {
            if (f.id) shownIdsRef.current.add(String(f.id));
          });
        }

        let appendedCount = 0;
        if (!append) {
          const seed = initialItems ?? [];
          const seen = new Set<string>();
          const merged: FileType[] = [];
          for (const f of seed) {
            const id = f.id ? String(f.id) : "";
            if (id && !seen.has(id)) {
              seen.add(id);
              merged.push(f);
            }
          }
          for (const f of incoming) {
            const id = f.id ? String(f.id) : "";
            if (id && !seen.has(id)) {
              seen.add(id);
              merged.push(f);
            }
          }
          const nextItems = merged.length > 0 ? merged : seed.length > 0 ? seed : incoming;
          setItems(nextItems);
          initialFeedKeyRef.current = initialItemsKey;
          for (const f of nextItems) {
            if (f.id) shownIdsRef.current.add(String(f.id));
          }
        } else {
          const prev = itemsRef.current;
          const existingIds = new Set(prev.map((f: FileType) => String(f.id)));
          // Never re-append a reel already in the deck — an empty batch just ends
          // the session feed instead of stacking duplicates.
          const newItems = incoming.filter((f: FileType) => !existingIds.has(String(f.id)));
          appendedCount = newItems.length;
          if (newItems.length > 0) setItems([...prev, ...newItems]);
        }

        if (following) {
          setHasMore(Boolean(data.nextCursor));
        } else if (userId) {
          setHasMore(
            incoming.length > 0 ||
              Boolean(data.nextCursor) ||
              Boolean(data.profile_has_more && !data.profile_exhausted),
          );
        } else if (append && appendedCount === 0) {
          setHasMore(false);
        } else {
          setHasMore(Boolean(data.nextCursor));
        }

        if (data.userActions) {
          setUserActions((prev) => {
            const merge = (a: string[], b: string[]) =>
              [...new Set([...a, ...b].map((id) => String(id).toLowerCase()))];
            return {
              likedFileIds: merge(prev.likedFileIds, data.userActions.likedFileIds ?? []),
              dislikedFileIds: merge(prev.dislikedFileIds, data.userActions.dislikedFileIds ?? []),
            };
          });
        }
        if (!append) setInitialLoadDone(true);
      } catch {
        if (generation !== feedGenerationRef.current) return;
        setHasMore(false);
        if (!append) setInitialLoadDone(true);
      } finally {
        if (generation === feedGenerationRef.current) {
          setIsLoadingMore(false);
        }
      }
    },
    [initialItemsKey, initialItems, isLoadingMore, userId, following],
  );

  // A reel opened by its own link always starts in the Reels feed.
  const routeKey = (routeItems ?? []).map((f) => String(f.id ?? f.unique_id ?? "")).join("|");
  useEffect(() => {
    if (routeKey) setReelFeedMode("reels");
  }, [routeKey]);

  useLayoutEffect(() => {
    void loadFeed(false);
  }, [loadFeed, initialItemsKey]);

  const handleEndReached = useCallback(() => {
    if (!userId || !hasMore || isLoadingMore) return;
    void loadFeed(true);
  }, [userId, hasMore, isLoadingMore, loadFeed]);

  const [reelPosterColors, setReelPosterColors] = useState<string[]>([]);

  const onReelPosterColors = useCallback((colors: string[]) => {
    setReelPosterColors(colors);
  }, []);

  const posterBackdropImage = reelPosterBackdropImage(reelPosterColors);

  // ONE shared, fixed ambience driven by whichever reel is active. The ref
  // always points at the active reel's <video>; the descriptor (id) remounts
  // the single Ambience so it re-samples the new element on each swipe.
  // Ambient mode is a signed-in-only feature — never run it for guests, even
  // if a stale/default setting says ambientMode=true.
  // On phones the full screen CSS blur under the glow recomposited on every
  // canvas update, which overheated mobile Safari. The canvas is only a few
  // pixels, so stretched to the screen it is already a soft glow: touch
  // devices get it without that blur, desktops keep the extra softness.
  const [finePointer] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(pointer: fine)").matches : false,
  );
  // Stage lights take over from ambient while they are up, unless asked to keep both.
  const ambientResting = useStageLightsOn() && playerSettings?.stageLightsPauseAmbient !== false;
  const stageSlotRef = useStageLightsSlot<HTMLDivElement>();
  const ambientEnabled = Boolean(userId) && playerSettings?.ambientMode === true && !ambientResting;
  // Follow the same ambient controls as the watch page: sync mode + size.
  const ambientSync = playerSettings?.ambientSync === true;
  const ambientSize = Math.max(1, Math.min(2, playerSettings?.ambientSize ?? 2));
  const activeVideoElRef = useRef<HTMLVideoElement | null>(null);
  const [ambienceDesc, setAmbienceDesc] = useState<{
    id: string;
    colors: string[];
    aspect: number | null;
    fileId: string;
    ownerId?: string;
  } | null>(null);
  const onActiveAmbience = useCallback((info: ReelAmbienceInfo) => {
    activeVideoElRef.current = info.el;
    setAmbienceDesc((prev) =>
      prev && prev.id === info.id && prev.aspect === info.aspect
        ? prev
        : { id: info.id, colors: info.colors, aspect: info.aspect, fileId: info.fileId, ownerId: info.ownerId },
    );
  }, []);

  // ONE global comments panel for the whole /reel page: it follows whichever
  // reel is playing (keyed by the active reel's fileId) and, on large screens,
  // docks beside the reel — pushing the stage (ambience + player) left so the
  // player still fits. Small screens fall back to the shared bottom drawer.
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [commentsReloadToken, setCommentsReloadToken] = useState(0);
  const [isLargeScreen, setIsLargeScreen] = useState(false);
  // Bounce limit on the comments reload so it can't be mashed to flood the API.
  const { attempt: attemptCommentsReload, coolingDown: reloadCoolingDown } = useRateLimit(3000);
  const reloadComments = useCallback(() => {
    if (attemptCommentsReload()) setCommentsReloadToken((t) => t + 1);
  }, [attemptCommentsReload]);
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(min-width: 1024px)");
    const update = () => setIsLargeScreen(mq.matches);
    update();
    mq.addEventListener?.("change", update);
    return () => mq.removeEventListener?.("change", update);
  }, []);

  // The comments panel follows the active reel by INDEX (reported the instant
  // the slide changes), not the ambience callback — that one waits for the video
  // element, so it lagged/blanked the panel on swipe.
  const [activeReel, setActiveReel] = useState<{
    fileId: string;
    ownerId?: string;
    uniqueId?: string;
    createdAt?: string | null;
    isAdult?: boolean;
    askable?: boolean;
    duration?: number;
  } | null>(null);

  /** Fire-and-forget flush; keepalive lets it survive navigation. */
  const flushWatchSignals = useCallback(() => {
    const items = pendingSignalsRef.current;
    if (items.length === 0) return;
    pendingSignalsRef.current = [];
    try {
      void fetch("/api/watch-signals", {
        method: "POST",
        credentials: "include",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: sessionIdRef.current, items }),
      }).catch(() => {});
    } catch {
      /* never break playback over analytics */
    }
  }, []);

  const onActiveItemChange = useCallback(
    (info: {
      fileId: string;
      ownerId?: string;
      categories?: string[];
      uniqueId?: string;
      createdAt?: string | null;
      isAdult?: boolean;
      askable?: boolean;
      duration?: number;
      position: number;
      pool?: string;
    }) => {
      setActiveReel((prev) =>
        prev && prev.fileId === info.fileId && prev.ownerId === info.ownerId
          ? prev
          : {
              fileId: info.fileId,
              ownerId: info.ownerId,
              uniqueId: info.uniqueId,
              createdAt: info.createdAt,
              isAdult: info.isAdult,
              askable: info.askable,
              duration: info.duration,
            },
      );

      const prev = prevReelRef.current;
      if (prev && prev.fileId !== info.fileId) {
        // Left the previous reel: remember it so it isn't served again, and
        // let how long they stayed decide which way it steers the session.
        const idLower = prev.fileId.toLowerCase();
        const remember = (list: string[], max: number) => [...list.filter((x) => x !== idLower), idLower].slice(-max);
        // Swiping back through earlier reels passes them quickly; that isn't a skip.
        const revisit = watchedReelIdsRef.current.includes(idLower);
        watchedReelIdsRef.current = remember(watchedReelIdsRef.current, 50);

        const dwellMs = Math.max(0, Date.now() - prev.enteredAt);
        const watchedMs = prev.duration ? Math.min(WATCHED_MS, prev.duration * 1000 * WATCHED_SHARE) : WATCHED_MS;
        if (dwellMs >= watchedMs) {
          personalizationService.trackSessionWatch(prev.fileId, prev.categories ?? null);
          sessionLikedRef.current = remember(sessionLikedRef.current, 12);
          sessionSkippedRef.current = sessionSkippedRef.current.filter((x) => x !== idLower);
        } else if (dwellMs < SKIP_MS && !revisit) {
          sessionSkippedRef.current = remember(sessionSkippedRef.current, 20);
        }

        // Long-term taste: queue the watch for /api/watch-signals (writes the
        // impressions + interest + creator-affinity tables the feed ranks on).
        // Dwell time separates a real watch from a fast skip server-side.
        if (userId) {
          pendingSignalsRef.current.push({
            fileId: prev.fileId,
            ownerId: prev.ownerId,
            categories: prev.categories,
            dwellMs: Math.max(0, Date.now() - prev.enteredAt),
            position: prev.position,
            pool: prev.pool,
          });
          if (pendingSignalsRef.current.length >= 8) flushWatchSignals();
        }
      }
      prevReelRef.current = {
        fileId: info.fileId,
        categories: info.categories,
        ownerId: info.ownerId,
        duration: info.duration,
        position: info.position,
        // Only the reel the deck opened on arrives without a list of its own.
        pool: info.pool ?? "entry",
        enteredAt: Date.now(),
      };
    },
    [userId, flushWatchSignals],
  );

  // Flush whatever is queued when the tab hides or the deck unmounts, counting
  // the reel currently on screen too (its dwell ends now).
  useEffect(() => {
    if (!userId) return;
    const flushWithCurrent = () => {
      const cur = prevReelRef.current;
      if (cur) {
        pendingSignalsRef.current.push({
          fileId: cur.fileId,
          ownerId: cur.ownerId,
          categories: cur.categories,
          dwellMs: Math.max(0, Date.now() - cur.enteredAt),
          position: cur.position,
          pool: cur.pool,
        });
        prevReelRef.current = { ...cur, enteredAt: Date.now() };
      }
      flushWatchSignals();
    };
    const onVisibility = () => {
      if (document.hidden) flushWithCurrent();
    };
    window.addEventListener("pagehide", flushWithCurrent);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flushWithCurrent);
      document.removeEventListener("visibilitychange", onVisibility);
      flushWithCurrent();
    };
  }, [userId, flushWatchSignals]);

  // Ask works like the comments: one panel for the page that follows the
  // playing reel, with a fresh chat per reel. The two share the side dock, so
  // opening one closes the other.
  const [askOpen, setAskOpen] = useState(false);
  const askReelId = userId && activeReel?.askable && activeReel.uniqueId ? activeReel.uniqueId : null;
  const openComments = useCallback((open: boolean) => {
    setCommentsOpen(open);
    if (open) setAskOpen(false);
  }, []);
  const openAsk = useCallback((open: boolean) => {
    setAskOpen(open);
    if (open) setCommentsOpen(false);
  }, []);
  useEffect(() => {
    if (!askReelId) setAskOpen(false);
  }, [askReelId]);
  const dockOpen = (commentsOpen && !!activeReel) || (askOpen && !!askReelId);

  const activeCommentFileId = activeReel?.fileId ?? null;
  // Phone only: the drawer sits on top of the reel, so a timestamp jump would
  // otherwise happen out of sight. The desktop panel sits beside the player and
  // has no reason to move.
  const closeComments = useCallback(() => setCommentsOpen(false), []);
  useCloseOnTimestampSeek(commentsOpen && !isLargeScreen, closeComments, activeCommentFileId);
  const activeCommentOwnerId = activeReel?.ownerId;
  const commentsBody =
    commentsOpen && activeCommentFileId ? (
      <CommentSection
        key={activeCommentFileId}
        fileId={activeCommentFileId}
        fileUniqueId={activeReel?.uniqueId}
        fileCreatedAt={activeReel?.createdAt}
        fileIsAdult={activeReel?.isAdult}
        currentUserId={userId ?? undefined}
        fileOwnerId={activeCommentOwnerId}
        isReel
        fillHeight
        reloadToken={commentsReloadToken}
        className="min-h-0 flex-1"
      />
    ) : null;

  return (
    // Starts where the sidebar ends and follows it as it opens or folds, so the
    // sidebar, the reel and the comments panel share the width instead of
    // covering each other. Phones have no sidebar beside the page.
    //
    // Like the app, the video runs to the bottom edge behind the frosted tab
    // bar; --reel-bottom-inset lifts every control above that bar.
    <ReelFullscreenProvider value={fullscreen}>
    <div
      className="fixed inset-y-0 right-0 z-[var(--z-reel)] reel_p flex overflow-hidden transition-[left] duration-200 ease-linear"
      style={
        {
          left: sidebarInset,
          "--reel-h": "100dvh",
          // On desktop the frame runs from under the header to near the bottom,
          // or the whole height in full screen, like YouTube Shorts.
          "--reel-frame-top": fullscreen.active ? "0.75rem" : "var(--app-top-nav-h, 3.5rem)",
          "--reel-frame-h": fullscreen.active
            ? "calc(100dvh - 1.5rem)"
            : "calc(100dvh - var(--app-top-nav-h, 3.5rem) - 1.5rem)",
          "--reel-bottom-inset": "var(--app-bottom-nav-h, 0px)",
        } as React.CSSProperties
      }
    >
      {/* STAGE: ambience + reel deck, and the size container each reel lays
          itself out against. It shrinks (flex-1) when the comments dock opens,
          so the reel and its caption rearrange to fit beside the panel. */}
      <div className="@container/reelstage relative h-full min-h-0 min-w-0 flex-1">
      {/*
        Ambient plate ~600px wide (centered): solid zinc-950 + poster palette from the active slide’s thumbnail.
      */}
      <div className="pointer-events-none absolute inset-0 z-0" aria-hidden>
        {/* Phones sit on the app's own background; the glow behind a reel there
            is ambient mode's job, so the poster palette is a desktop thing. */}
        <div className="absolute inset-0 bg-background lg:bg-zinc-950" />
        <div className="absolute inset-0 hidden items-center justify-center px-0 lg:flex">
          <div
            className={cn(
              "ambience-wrap pointer-events-none relative z-0 w-full overflow-visible",
              "h-full max-h-[100dvh] max-w-[min(100vw,600px)]",
              "lg:h-[min(96dvh,calc(100dvh-1rem))] lg:max-h-[100dvh]",
              "origin-center scale-[1.2]",
            )}
          >
            <div
              className="absolute inset-0 blur-3xl opacity-[0.78]"
              style={{
                ...(posterBackdropImage ? { backgroundImage: posterBackdropImage } : {}),
                WebkitMaskImage: `${REEL_AMB_MASKRadial}, ${REEL_AMB_MASKHorizontal}`,
                WebkitMaskSize: "100% 100%, 100% 100%",
                WebkitMaskRepeat: "no-repeat, no-repeat",
                WebkitMaskPosition: "center, center",
                maskImage: `${REEL_AMB_MASKRadial}, ${REEL_AMB_MASKHorizontal}`,
                maskSize: "100% 100%, 100% 100%",
                maskRepeat: "no-repeat, no-repeat",
                maskPosition: "center, center",
                maskComposite: "intersect",
              }}
            />
          </div>
        </div>
        {/* Stage lights paint here: over the plate, under the deck. */}
        <div ref={stageSlotRef} className="absolute inset-0 isolate" />

        {/* The live, shared ambience  one Ambience instance, fixed behind the
            deck, sized to the active reel's aspect ratio, re-sampling the new
            video on each swipe (keyed by id). */}
        {ambientEnabled && ambienceDesc && (
          <div className="absolute inset-0 flex items-center justify-center">
            <div
              className={cn(
                "relative h-full max-h-[100dvh] origin-center overflow-visible opacity-80 lg:h-[var(--reel-frame-h)]",
                finePointer && "blur-3xl",
              )}
              style={{
                // Size follows the ambient-size control (1×2×).
                transform: `scale(${ambientSize})`,
                aspectRatio:
                  ambienceDesc.aspect && ambienceDesc.aspect > 0 ? String(ambienceDesc.aspect) : "9 / 16",
                WebkitMaskImage: `${REEL_AMB_MASKRadial}, ${REEL_AMB_MASKHorizontal}`,
                WebkitMaskSize: "100% 100%, 100% 100%",
                WebkitMaskRepeat: "no-repeat, no-repeat",
                WebkitMaskPosition: "center, center",
                maskImage: `${REEL_AMB_MASKRadial}, ${REEL_AMB_MASKHorizontal}`,
                maskSize: "100% 100%, 100% 100%",
                maskRepeat: "no-repeat, no-repeat",
                maskPosition: "center, center",
                maskComposite: "intersect",
              }}
            >
              <Ambience
                key={ambienceDesc.id}
                colors={ambienceDesc.colors}
                videoRef={activeVideoElRef}
                videoReady
                sync={ambientSync}
              />
            </div>
          </div>
        )}
      </div>

      <div className="relative z-[1] flex h-full min-h-0 flex-col">
      {items.length > 0 ? (
        <ReelSwiper
          items={items}
          onEndReached={handleEndReached}
          hasMore={hasMore}
          isLoadingMore={isLoadingMore}
          userActions={userActions}
          onReelPosterColors={onReelPosterColors}
          onActiveAmbience={onActiveAmbience}
          commentsOpen={commentsOpen}
          onCommentsOpenChange={openComments}
          askOpen={askOpen}
          onAskOpenChange={openAsk}
          onActiveItemChange={onActiveItemChange}
        />
      ) : initialLoadDone ? (
        <div className="flex h-full w-full flex-col items-center justify-center gap-4 px-6 text-white/80">
          {following ? (
            needsSignIn ? (
              <>
                <p className="text-center text-lg font-semibold text-white">Reels from people you follow</p>
                <p className="text-center text-sm">Sign in to see new reels from the channels you subscribe to.</p>
                <Link to="/auth/login" className="rounded-full bg-white px-5 py-2 text-sm font-semibold text-black transition-opacity hover:opacity-90">
                  Sign in
                </Link>
              </>
            ) : (
              <>
                <p className="text-center text-lg font-semibold text-white">Nothing new from people you follow</p>
                <p className="text-center text-sm">Subscribe to creators and their reels show up here.</p>
                <button type="button" onClick={() => setReelFeedMode("reels")} className="rounded-full bg-white px-5 py-2 text-sm font-semibold text-black transition-opacity hover:opacity-90">
                  Back to Reels
                </button>
              </>
            )
          ) : (
            <>
              <p className="text-center text-lg">No reels to show yet.</p>
              <p className="text-center text-sm">Upload or mark content as reels to see them here.</p>
            </>
          )}
        </div>
      ) : (
        <div className="flex h-full w-full items-center justify-center">
          <div className="h-10 w-10 animate-spin rounded-full border-2 border-white/30 border-t-white" />
        </div>
      )}
      </div>
      </div>

      {/* Desktop book-form dock for comments or Ask: docks on the right and
          pushes the stage left (its animated width drives the flex-1 stage). */}
      <div
        className={cn(
          "hidden shrink-0 overflow-hidden transition-[width] duration-300 ease-out lg:block",
          dockOpen ? "lg:w-[26rem]" : "lg:w-0",
        )}
      >
        {commentsOpen && activeCommentFileId ? (
          <div className="flex h-full w-[26rem] flex-col overflow-hidden border-l border-border bg-background pt-[var(--app-top-nav-h,0px)]">
            <div className="flex shrink-0 items-center justify-between border-b px-4 py-3">
              <h2 className="text-base font-semibold text-foreground">Comments</h2>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={reloadComments}
                  disabled={reloadCoolingDown}
                  aria-label="Reload comments"
                  className="rounded-full p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40 disabled:hover:bg-transparent"
                >
                  <RotateCw className={cn("h-4 w-4", reloadCoolingDown && "animate-spin")} />
                </button>
                <button
                  type="button"
                  onClick={() => setCommentsOpen(false)}
                  aria-label="Close comments"
                  className="rounded-full p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-3 py-2">
              {commentsBody}
            </div>
          </div>
        ) : null}
        {/* Docked here on desktop; on phones it opens as its own sheet over everything. */}
        <div
          className={cn(
            "h-full w-[26rem] flex-col overflow-hidden border-l border-border bg-background pt-[var(--app-top-nav-h,0px)]",
            askOpen && askReelId ? "flex" : "hidden",
          )}
        >
          {askReelId && activeReel ? (
            <AskPanel
              key={askReelId}
              docked
              open={askOpen}
              onOpenChange={setAskOpen}
              fileId={activeReel.fileId}
              uniqueId={askReelId}
              duration={activeReel.duration}
            />
          ) : null}
        </div>
      </div>

      {/* Small screens: the app's comments sheet, with its detents and gestures (no push). */}
      {!isLargeScreen ? (
        <NativeSheet open={commentsOpen} onOpenChange={openComments}>
          <NativeSheetContent
            fill
            title="Comments"
            bodyClassName="border-t border-border/60"
            actions={
              <button
                type="button"
                onClick={reloadComments}
                disabled={reloadCoolingDown}
                aria-label="Reload comments"
                className="flex size-9 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted active:bg-muted disabled:opacity-40 disabled:hover:bg-transparent"
              >
                <RotateCw className={cn("size-4", reloadCoolingDown && "animate-spin")} />
              </button>
            }
          >
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{commentsBody}</div>
          </NativeSheetContent>
        </NativeSheet>
      ) : null}
    </div>
    </ReelFullscreenProvider>
  );
};

export default Reel;
