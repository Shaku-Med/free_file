import { useCallback, useEffect, useState, type ReactNode } from "react";
import { isMobile } from "react-device-detect";
import { useNavigate, useParams } from "react-router";
import {
  ThumbsUp,
  ThumbsDown,
  Heart,
  Send,
  MessageCircle,
  MessageCircleQuestionMark,
  Share2,
  Link2,
  Loader2,
  MoreHorizontal,
  MoreVertical,
  Pencil,
  Bookmark,
  MoveVertical,
  Trash2,
  CircleStop,
  Flag,
  EyeOff,
  UserMinus,
} from "lucide-react";
import { ReportDialog } from "~/components/ReportDialog";
import { hideFromFeed } from "~/lib/feedPreferences.client";
import { formatNumber } from "~/lib/utils/formatNumber";
import { useRateLimit } from "~/lib/hooks/useRateLimit";
import { ShareModal } from "~/components/ShareModal";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { cn } from "~/lib/utils";
import { Dialog, DialogContent } from "~/components/ui/dialog";
import { NativeSheet, NativeSheetContent } from "~/components/ui/native-sheet";
import CommentSection from "~/routes/Dynamic/components/Comments/CommentSection";
import { useFileContext } from "~/lib/Context/Context";
import { useCloseOnTimestampSeek } from "~/lib/hooks/useCloseOnTimestampSeek";
import { personalizationService } from "~/lib/Services/PersonalizationService";
import { playbackPositionField } from '~/lib/playback/positionRegistry';
import { useSave } from "~/lib/save/useSave";

export interface ActionsProps {
  fileId: string;
  uniqueId: string;
  likeCount: number;
  dislikeCount: number;
  commentCount: number;
  liked: boolean;
  disliked: boolean;
  isOwner: boolean;
  isAdult?: boolean;
  onEdit?: () => void;
  onDelete?: () => void;
  /** Owner only, while it processes: stop it and remove the upload. */
  onStopProcessing?: () => void;
  onUpdate?: (updates: {
    liked: boolean;
    disliked: boolean;
    like_count: number;
    dislike_count: number;
  }) => void;
  /** If set, called when building the share URL so `?t=seconds` matches live playback (HLS). */
  getShareTimestamp?: () => number;
  /**
   * After a successful native share or copy, we try to record it server-side.
   * If `serverCount` is provided, use that value; otherwise increment locally (e.g. optimistic +1).
   */
  onShareSuccess?: (serverCount?: number) => void;
  /**
   * Canonical page path for share/copy link (leading slash), e.g. `/reel/my-slug` or `/abc-uuid`.
   * Defaults to `/${uniqueId}` when omitted.
   */
  sharePagePath?: string;
  /** Logged-in user id from the page loader; saving needs it. */
  currentUserId?: string | null;
  /** File `created_at` for comment image uploads (GitHub path under the post folder). */
  fileCreatedAt?: string | null;
  /** Current playback time for share modal timestamp feature */
  currentTime?: number;
  fileOwnerId?: string;
  commentsEnabled?: boolean;
  highlightCommentId?: string | null;
  /**
   * When `onCommentsOpenChange` is set, the comments drawer/dialog open state is controlled by the parent
   * (e.g. a large mobile “Comments” card on the watch page).
   */
  commentsOpen?: boolean;
  onCommentsOpenChange?: (open: boolean) => void;
  /** Forwarded to the embedded CommentSection so posts/deletes here update the visible count. */
  onCommentCountDelta?: (delta: number) => void;
  /**
   * When true, the comment button still toggles `onCommentsOpenChange`, but
   * Actions does NOT render its own drawer/dialog  the PARENT renders the
   * comments UI (e.g. the desktop reel renders a side-by-side panel). Prevents
   * double-rendering when the action rail is mounted more than once.
   */
  suppressCommentsUi?: boolean;
  /**
   * Visual layout.
   * - `default`: horizontal pill row. Share/Save pills only on the watch page main row; feed cards use More.
   * - `reel`: vertical stack of circular icon buttons (reels shell).
   * - `tiktok`: same as `reel` (alias for PiP / vertical-feed).
   * - `shortsShelf`: only the ⋮ menu (YouTube Shorts–style shelf tile).
   */
  layout?: "default" | "reel" | "tiktok" | "shortsShelf";
  howLikesDislikeComments?: boolean;
  /** Rendered inside a video card, never the watch page's main actions row. */
  inCard?: boolean;
  /**
   * Instagram-style reel rail: drops the dislike, uses a heart for likes and a
   * paper-plane for share, and (when `reelAudioArt` is set) shows an audio
   * thumbnail at the bottom. Only affects `reel`/`tiktok` layouts.
   */
  instagramStyle?: boolean;
  /**
   * Audio/album art element for the bottom of the IG rail. Pass the shared
   * thumbnail loader (e.g. `ImageLoad`) so it reuses the existing fail-safe /
   * caching handling instead of a bare `<img>`.
   */
  reelAudioArt?: ReactNode;
  /** Shrinks spacing and labels on short viewports (reel / tiktok layouts only). */
  reelDensity?: "comfortable" | "compact" | "minimal";
  /** Ref to the reel like icon (for double-tap fly-to-target animation). */
  reelLikeIconRef?: React.RefObject<HTMLSpanElement | null>;
  /** Shows an Ask button (reel rail and watch page row) that toggles the page's Ask panel. */
  onAskToggle?: () => void;
  askOpen?: boolean;
}

type InteractionResponse = {
  liked?: boolean;
  disliked?: boolean;
  like_count?: number;
  dislike_count?: number;
  user_has_liked?: boolean;
  user_has_disliked?: boolean;
};

function normalizeInteraction(json: InteractionResponse | null): {
  liked: boolean;
  disliked: boolean;
  like_count: number;
  dislike_count: number;
} | null {
  if (!json) return null;
  const liked = json.liked ?? json.user_has_liked ?? false;
  const disliked = json.disliked ?? json.user_has_disliked ?? false;
  const like_count = Number(json.like_count) || 0;
  const dislike_count = Number(json.dislike_count) || 0;
  return { liked, disliked, like_count, dislike_count };
}

async function postInteraction(
  url: string,
  body: Record<string, unknown>,
): Promise<{ ok: boolean; json: InteractionResponse | null; status: number }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    credentials: "include",
  });
  let json: InteractionResponse | null = null;
  try {
    const text = await res.text();
    if (text) json = JSON.parse(text) as InteractionResponse;
  } catch {
    json = null;
  }
  return { ok: res.ok, json, status: res.status };
}

/** Path from site root, e.g. `/uuid` or `/reel/slug` (each segment encoded). */
function buildPageShareUrl(pathFromRoot: string, seconds?: number) {
  if (typeof window === "undefined") return "";
  const trimmed = pathFromRoot.replace(/^\//, "");
  const segments = trimmed.split("/").filter(Boolean);
  const path = segments.length ? `/${segments.map(encodeURIComponent).join("/")}` : "";
  const base = `${window.location.origin}${path}`;
  if (seconds != null && Number.isFinite(seconds) && seconds > 1) {
    return `${base}?t=${Math.floor(seconds)}`;
  }
  return base;
}

export default function Actions({
  fileId,
  uniqueId,
  likeCount,
  dislikeCount,
  commentCount,
  liked,
  disliked,
  isOwner,
  isAdult,
  onEdit,
  onDelete,
  onStopProcessing,
  onUpdate,
  getShareTimestamp,
  onShareSuccess,
  sharePagePath,
  currentUserId,
  currentTime,
  fileCreatedAt,
  fileOwnerId,
  commentsEnabled = true,
  highlightCommentId = null,
  commentsOpen: commentsOpenProp,
  onCommentsOpenChange,
  onCommentCountDelta,
  suppressCommentsUi = false,
  layout = "default",
  howLikesDislikeComments = true,
  inCard = false,
  instagramStyle = false,
  reelAudioArt,
  reelDensity = "comfortable",
  reelLikeIconRef,
  onAskToggle,
  askOpen = false,
}: ActionsProps) {
  const navigate = useNavigate();
  const { setFiles } = useFileContext();
  const [likeBusy, setLikeBusy] = useState(false);
  const [dislikeBusy, setDislikeBusy] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);
  const [canWebShare, setCanWebShare] = useState(false);
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);

  const { saved, busy: saveBusy, toggle: toggleSave, ensureStatus: ensureSaveStatus } = useSave(fileId, currentUserId);
  const [internalCommentsOpen, setInternalCommentsOpen] = useState(false);
  const [likeButtonPop, setLikeButtonPop] = useState(false);
  const isCommentsControlled = typeof onCommentsOpenChange === "function";
  const commentsPanelOpen = isCommentsControlled ? Boolean(commentsOpenProp) : internalCommentsOpen;
  const setCommentsPanelOpen = useCallback(
    (open: boolean) => {
      if (isCommentsControlled) onCommentsOpenChange!(open);
      else setInternalCommentsOpen(open);
    },
    [isCommentsControlled, onCommentsOpenChange],
  );
  // The comments overlay covers the card it belongs to, so a timestamp tap has
  // to hand the screen back before the jump is worth anything.
  const closeCommentsPanel = useCallback(() => setCommentsPanelOpen(false), [setCommentsPanelOpen]);
  useCloseOnTimestampSeek(commentsPanelOpen, closeCommentsPanel, fileId);

  useEffect(() => {
    if (!isMobile || !highlightCommentId) return;
    setCommentsPanelOpen(true);
  }, [highlightCommentId, isMobile, setCommentsPanelOpen]);

  const routeParams = useParams();
  const routeDynamicId = routeParams.id;
  const routeReelUniqueId = routeParams.uniqueId;
  const pagePathForShare = sharePagePath ?? `/${uniqueId}`;
  const isOnThisFilePage = Boolean(
    (routeDynamicId &&
      (routeDynamicId === uniqueId || routeDynamicId === fileId)) ||
      (routeReelUniqueId && routeReelUniqueId === uniqueId),
  );
  /** Watch page main actions row — not feed cards, sidebar, or related tiles. */
  // A card can point at the page you're on (the current episode in the series
  // list), which must not grow the main row's Share/Save pills.
  const shareSaveInRow = isOnThisFilePage && layout === "default" && !inCard;

  const pulseLikeButton = useCallback(() => {
    setLikeButtonPop(true);
    window.setTimeout(() => setLikeButtonPop(false), 520);
  }, []);

  useEffect(() => {
    setCanWebShare(typeof navigator !== "undefined" && typeof navigator.share === "function");
  }, []);

  const isReel = layout === "reel" || layout === "tiktok";

  // The watch row and the reel rail show Save as a button of its own, so they
  // need the state up front; cards ask when their menu opens.
  useEffect(() => {
    if (shareSaveInRow || isReel) ensureSaveStatus();
  }, [shareSaveInRow, isReel, ensureSaveStatus]);

  const requireAuth = useCallback(() => {
    const next = typeof window !== "undefined" ? window.location.pathname + window.location.search : "/";
    navigate(`/auth/login?redirect=${encodeURIComponent(next)}`);
  }, [navigate]);

  // One shared bounce limit for the like/dislike pair, so rapidly toggling (or
  // flipping like↔dislike) can't flood /api/likes. ~600ms is below human
  // intentional-tap speed but kills mashing.
  const { attempt: attemptInteraction } = useRateLimit(600);

  const applyLikeDislike = useCallback(
    async (kind: "like" | "dislike") => {
      if (!onUpdate) {
        requireAuth();
        return;
      }
      if (!attemptInteraction()) return;
      const setBusy = kind === "like" ? setLikeBusy : setDislikeBusy;
      setBusy(true);
      const url = kind === "like" ? "/api/likes" : "/api/dislikes";
      const { ok, json, status } = await postInteraction(url, { fileId, ...playbackPositionField(fileId) });
      setBusy(false);
      if (status === 401) {
        requireAuth();
        return;
      }
      const norm = normalizeInteraction(json);
      if (ok && norm) {
        // Steer the in-session feed toward what the user just liked.
        const cats = (json as { categories?: unknown } | null)?.categories;
        if (kind === "like" && norm.liked && Array.isArray(cats)) {
          personalizationService.trackSessionLike(cats as string[]);
        }
        onUpdate(norm);
        return;
      }
      const alt = await postInteraction("/api/interactions", {
        fileId,
        action: kind === "like" ? "toggle_like" : "toggle_dislike",
      });
      const normAlt = normalizeInteraction(alt.json);
      if (alt.ok && normAlt) onUpdate(normAlt);
    },
    [fileId, onUpdate, requireAuth, attemptInteraction],
  );

  const recordShare = useCallback(async () => {
    if (!onShareSuccess) return;
    const attempts = [
      () => postInteraction("/api/interactions", { fileId, action: "share" }),
      () => postInteraction("/api/interactions", { fileId, type: "share" }),
      () => postInteraction("/api/interactions", { fileId, share: true }),
    ];
    for (const run of attempts) {
      const { ok, json } = await run();
      if (!ok || !json) continue;
      const raw = (json as { share_count?: number }).share_count;
      if (raw != null) {
        const n = Number(raw);
        if (!Number.isNaN(n)) {
          onShareSuccess(n);
          return;
        }
      }
      onShareSuccess();
      return;
    }
    onShareSuccess();
  }, [fileId, onShareSuccess]);

  const resolveShareSeconds = useCallback(() => {
    const t = getShareTimestamp?.();
    return t != null && Number.isFinite(t) ? t : undefined;
  }, [getShareTimestamp]);

  const onShareNative = useCallback(async () => {
    const url = buildPageShareUrl(pagePathForShare, resolveShareSeconds());
    if (!url) return;
    setShareBusy(true);
    try {
      if (navigator.share) {
        await navigator.share({
          title: document.title,
          url,
        });
        await recordShare();
      }
    } catch (e) {
      if ((e as Error)?.name !== "AbortError") {
        /* user cancelled or error */
      }
    } finally {
      setShareBusy(false);
    }
  }, [pagePathForShare, resolveShareSeconds, recordShare]);

  const onCopyLink = useCallback(async () => {
    const url = buildPageShareUrl(pagePathForShare, resolveShareSeconds());
    if (!url) return;
    setShareBusy(true);
    try {
      await navigator.clipboard.writeText(url);
      await recordShare();
    } catch {
      try {
        const ta = document.createElement("textarea");
        ta.value = url;
        ta.style.position = "fixed";
        ta.style.left = "-9999px";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        await recordShare();
      } catch {
        /* ignore */
      }
    } finally {
      setShareBusy(false);
    }
  }, [pagePathForShare, resolveShareSeconds, recordShare]);

  /** Reel share: native share sheet when available, else the share modal. */
  const openReelShare = useCallback(() => {
    if (canWebShare) void onShareNative();
    else setShareModalOpen(true);
  }, [canWebShare, onShareNative]);

  const openComments = useCallback(() => {
    if (isOnThisFilePage && !isMobile) {
      const el = document.getElementById("comments");
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
    }
    setCommentsPanelOpen(!commentsPanelOpen);
  }, [isOnThisFilePage, isMobile, commentsPanelOpen, setCommentsPanelOpen]);

  // Row buttons sit on the theme's secondary fill. Hover and the on state mix
  // in some foreground, so they darken in light themes and lighten in dark ones.
  const pillFill =
    "bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_8%)]";
  const pillOn =
    "bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_14%)] hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_18%)]";
  const pillFocus =
    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

  const pillOuter = cn(
    "inline-flex shrink-0 items-center justify-center gap-2 rounded-full px-4 py-2 text-sm font-medium transition-[background-color,transform] duration-150 active:scale-[0.97] disabled:opacity-50 disabled:active:scale-100 data-[state=open]:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_14%)]",
    pillFill,
    pillFocus,
  );

  const moreTriggerClass = cn(
    "inline-flex size-9 shrink-0 items-center justify-center rounded-full transition-[background-color,transform] duration-150 active:scale-[0.94] disabled:opacity-50 data-[state=open]:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_14%)]",
    howLikesDislikeComments ? pillFill : "bg-transparent text-foreground hover:bg-accent/60",
    pillFocus,
  );

  const countClass = "tabular-nums text-muted-foreground";

  const segmentBtn =
    "inline-flex flex-1 min-w-0 items-center justify-center gap-2 px-4 py-2 text-sm font-medium transition-colors duration-150 hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_8%)] focus-visible:outline-none focus-visible:relative focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:opacity-50";

  const reelDensityCompact = reelDensity === "compact" || reelDensity === "minimal";
  const reelDensityMinimal = reelDensity === "minimal";

  /** Phones get small plain icons with a shadow, so the rail barely covers the video.
      Desktop has the room for a frosted circle. */
  const reelGlass = "text-white lg:bg-black/40 lg:ring-1 lg:ring-white/10 lg:backdrop-blur-md";
  const reelHit = "max-lg:w-11";
  const reelIconBtn = cn(
    "flex items-center justify-center rounded-full transition active:scale-90 lg:hover:bg-black/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 disabled:opacity-50",
    reelGlass,
    "size-8",
    reelDensityMinimal ? "lg:size-9" : reelDensityCompact ? "lg:size-10" : "lg:size-11",
  );

  const reelIconSize = cn(
    "size-[1.375rem] max-lg:drop-shadow-[0_1px_2px_rgba(0,0,0,0.65)]",
    reelDensityMinimal ? "lg:size-[1.1rem]" : reelDensityCompact ? "lg:size-[1.2rem]" : "lg:size-[1.3rem]",
  );

  // Liked / disliked state is carried by the ICON (fill), not a button chrome.
  const reelIconBtnLiked = "text-white";
  const reelIconBtnDisliked = "text-white";

  const reelMoreTriggerClass = cn(
    "inline-flex shrink-0 items-center justify-center rounded-full transition active:scale-90 lg:hover:bg-black/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 disabled:opacity-50 data-[state=open]:bg-black/60",
    reelGlass,
    "size-8",
    reelDensityMinimal ? "lg:size-9" : reelDensityCompact ? "lg:size-10" : "lg:size-11",
  );

  const reelLabel =
    "font-semibold tabular-nums tracking-tight text-white [text-shadow:0_1px_3px_rgba(0,0,0,0.9)]";

  const reelLabelClass = cn(
    reelLabel,
    "text-[11px] max-lg:leading-none",
    reelDensityMinimal && "lg:text-[10px]",
  );

  const reelRowGapClass = cn("gap-2", reelDensityMinimal ? "lg:gap-2" : reelDensityCompact ? "lg:gap-2.5" : "lg:gap-3");

  /** Like Instagram's rail, only counts get text; the other icons speak for themselves. */
  const reelAuxLabel = (_text: string) => null;

  const isShortsShelf = layout === "shortsShelf";

  const saveLabel = saved ? "Saved" : "Save";
  const saveIcon = (className: string) => (
    <Bookmark className={cn(className, "shrink-0", saved && "fill-current")} aria-hidden />
  );

  const savePill = (
    <button
      type="button"
      className={cn(pillOuter, "max-md:hidden", saved && pillOn)}
      onClick={() => void toggleSave()}
      disabled={saveBusy}
      aria-pressed={saved}
      aria-label={saveLabel}
    >
      {saveIcon("h-[1.125rem] w-[1.125rem]")}
      <span>{saveLabel}</span>
    </button>
  );

  const moreDropdown = (
    <DropdownMenu modal={!isReel || isShortsShelf} onOpenChange={(open) => open && ensureSaveStatus()}>
      <DropdownMenuTrigger asChild>
        {isShortsShelf ? (
          <button
            type="button"
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-transparent text-muted-foreground transition-colors hover:border-border/50 hover:bg-muted/80 hover:text-foreground data-[state=open]:border-border/50 data-[state=open]:bg-muted/85 data-[state=open]:text-foreground dark:hover:bg-muted/50"
            aria-label="More options"
          >
            <MoreVertical className="size-4 shrink-0" strokeWidth={2} aria-hidden />
          </button>
        ) : isReel ? (
          <button
            type="button"
            className={cn("flex flex-col items-center", reelHit, reelDensityMinimal ? "gap-0.5" : "gap-1.5")}
            aria-label="More options"
          >
            <span className={reelMoreTriggerClass}>
              <MoveVertical className={cn(reelIconSize, "shrink-0")} aria-hidden />
            </span>
            {reelAuxLabel("More")}
          </button>
        ) : (
          <button type="button" className={`${moreTriggerClass}`} aria-label="More options">
            <MoreVertical className="size-[1.125rem] shrink-0" aria-hidden />
          </button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        side={isReel && !isShortsShelf ? "top" : "bottom"}
        sideOffset={isReel && !isShortsShelf ? 8 : 4}
        className={cn(
          "z-[200] rounded-xl border-border/80 p-1 shadow-lg",
          isShortsShelf ? "min-w-[13.5rem]" : "min-w-[12rem]",
        )}
      >
          {isOwner && (typeof onEdit === "function" || typeof onDelete === "function" || typeof onStopProcessing === "function") ? (
            <>
              <DropdownMenuGroup>
                {typeof onEdit === "function" && (
                  <DropdownMenuItem onSelect={() => onEdit()}>
                    <Pencil className="size-4" aria-hidden />
                    Edit upload
                  </DropdownMenuItem>
                )}
                {typeof onStopProcessing === "function" && (
                  <DropdownMenuItem
                    onSelect={() => onStopProcessing()}
                    className="text-destructive focus:text-destructive"
                  >
                    <CircleStop className="size-4" aria-hidden />
                    Stop processing
                  </DropdownMenuItem>
                )}
                {typeof onDelete === "function" && (
                  <DropdownMenuItem
                    onSelect={() => onDelete()}
                    className="text-destructive focus:text-destructive"
                  >
                    <Trash2 className="size-4" aria-hidden />
                    Delete
                  </DropdownMenuItem>
                )}
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
            </>
          ) : null}
          <DropdownMenuGroup>
            {/* The watch row shows Save and Share as buttons on wider screens,
                so the menu only repeats them where the row hides them. */}
            <DropdownMenuItem
              disabled={saveBusy}
              className={cn(shareSaveInRow && "md:hidden")}
              onSelect={() => void toggleSave()}
            >
              {saveIcon("size-4")}
              {saved ? "Remove from Saved" : "Save"}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => setShareModalOpen(true)}
              className={cn(shareSaveInRow && "md:hidden")}
            >
              <Share2 className="size-4" aria-hidden />
              Share
            </DropdownMenuItem>
            <DropdownMenuItem disabled={shareBusy} onSelect={() => void onCopyLink()}>
              <Link2 className="size-4" aria-hidden />
              Copy link
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openComments()}>
              <MessageCircle className="size-4" aria-hidden />
              <span className="flex-1">Comments</span>
              <span className={cn(countClass, "text-xs")}>{formatNumber(commentCount)}</span>
            </DropdownMenuItem>
          </DropdownMenuGroup>

          {!isOwner && currentUserId ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuItem
                  onSelect={() => {
                    // notInterested() feeds feed_negative_signals, which the feed
                    // ranking actually reads; hideFromFeed keeps the prefs list +
                    // toast. Then drop the card from the current feed view.
                    if (fileId) void personalizationService.notInterested(fileId);
                    void hideFromFeed("file", uniqueId, {
                      successText: "Got it. We'll show less like this.",
                    });
                    setFiles?.((prev) =>
                      prev.filter((f) => f.id !== fileId && f.unique_id !== uniqueId),
                    );
                  }}
                >
                  <EyeOff className="size-4" aria-hidden />
                  Not interested
                </DropdownMenuItem>
                {fileOwnerId ? (
                  <DropdownMenuItem
                    onSelect={() => {
                      void personalizationService.hideCreator(fileOwnerId);
                      void hideFromFeed("user", fileOwnerId, {
                        successText: "We won't recommend this creator.",
                      });
                      setFiles?.((prev) => prev.filter((f) => f.owner_id !== fileOwnerId));
                    }}
                  >
                    <UserMinus className="size-4" aria-hidden />
                    Don't recommend creator
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem onSelect={() => setReportOpen(true)}>
                  <Flag className="size-4" aria-hidden />
                  Report
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
  );

  /** Same segmented like/dislike pill as the watch row; reel/tiktok stacks the two halves vertically. */
  const likeDislikeSegment = (
    <div
      className={cn(
        "inline-flex shrink-0 overflow-hidden rounded-full",
        isReel
          ? "flex-col items-stretch divide-y divide-white/15 border border-white/18 bg-black/45 backdrop-blur-md"
          : "flex-row items-center bg-secondary text-secondary-foreground",
      )}
      role="group"
      aria-label="Like and dislike"
    >
      <button
        type="button"
        className={cn(
          segmentBtn,
          isReel && "flex-col gap-1 py-2.5 text-white hover:bg-white/10",
          !isReel && "pr-3",
          !isReel && liked && pillOn,
          isReel && liked && "bg-primary/35 text-white hover:bg-primary/45",
        )}
        onClick={() => applyLikeDislike("like")}
        disabled={likeBusy}
        aria-pressed={liked}
        aria-label={liked ? "Unlike" : "Like"}
      >
        {likeBusy ? (
          <Loader2 className="h-[1.125rem] w-[1.125rem] shrink-0 animate-spin" aria-hidden />
        ) : (
          <ThumbsUp className={cn("h-[1.125rem] w-[1.125rem] shrink-0", liked && "fill-current")} aria-hidden />
        )}
        <span className={cn(isReel ? reelLabel : "tabular-nums", isReel && "text-[11px] leading-none")}>
          {formatNumber(likeCount)}
        </span>
      </button>
      {isReel ? null : <span aria-hidden className="h-5 w-px shrink-0 bg-foreground/15" />}
      <button
        type="button"
        className={cn(
          segmentBtn,
          isReel && "flex-col gap-1 py-2.5 text-white hover:bg-white/10",
          !isReel && "pl-3",
          !isReel && disliked && pillOn,
          isReel && disliked && "bg-rose-500/30 text-white hover:bg-rose-500/40",
        )}
        onClick={() => applyLikeDislike("dislike")}
        disabled={dislikeBusy}
        aria-pressed={disliked}
        aria-label={disliked ? "Remove dislike" : "Dislike"}
      >
        {dislikeBusy ? (
          <Loader2 className="h-[1.125rem] w-[1.125rem] shrink-0 animate-spin" aria-hidden />
        ) : (
          <ThumbsDown className={cn("h-[1.125rem] w-[1.125rem] shrink-0", disliked && "fill-current")} aria-hidden />
        )}
        <span className={cn(isReel ? reelLabel : "tabular-nums", isReel && "text-[11px] leading-none")}>
          {formatNumber(dislikeCount)}
        </span>
      </button>
    </div>
  );

  const defaultRow = (
    <div className="flex flex-nowrap items-center gap-1.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {howLikesDislikeComments ? likeDislikeSegment : null}

      {howLikesDislikeComments && (
      <button type="button" className={pillOuter} onClick={openComments} aria-label="View comments">
        <MessageCircle className="h-[1.125rem] w-[1.125rem] shrink-0" aria-hidden />
        <span className="tabular-nums">{formatNumber(commentCount)}</span>
      </button>
      )}

      {onAskToggle ? (
        <button
          // Marks it as an Ask launcher, so closing the panel returns focus here.
          data-ask-launcher=""
          type="button"
          className={cn(pillOuter, askOpen && pillOn)}
          onClick={onAskToggle}
          aria-expanded={askOpen}
          aria-controls="ask-dock"
          aria-label={askOpen ? "Close Ask" : "Ask about this video"}
        >
          <MessageCircleQuestionMark className="h-[1.125rem] w-[1.125rem] shrink-0" aria-hidden />
          <span>Ask</span>
        </button>
      ) : null}

      {shareSaveInRow ? (
        <>
          <button
            type="button"
            className={cn(pillOuter, "max-md:hidden")}
            onClick={openReelShare}
            disabled={shareBusy}
            aria-label="Share"
          >
            {shareBusy ? (
              <Loader2 className="h-[1.125rem] w-[1.125rem] shrink-0 animate-spin" aria-hidden />
            ) : (
              <Share2 className="h-[1.125rem] w-[1.125rem] shrink-0" aria-hidden />
            )}
            <span>Share</span>
          </button>
          {savePill}
        </>
      ) : null}

      {moreDropdown}
    </div>
  );

  /** YouTube-Shorts-style rail: like + count, dislike, comment + count, share,
      more, and the sound art tile at the bottom. */
  const instagramReelRow = (
    <div className={cn("flex flex-col items-center", reelRowGapClass)}>
      {howLikesDislikeComments ? (
        // Like and dislike share one tall pill, as on the app's reel rail.
        <div
          role="group"
          aria-label="Like and dislike"
          className={cn(
            "flex w-11 flex-col max-lg:items-center max-lg:gap-2 lg:overflow-hidden lg:rounded-full",
            reelGlass,
            reelDensityMinimal ? "lg:w-9" : reelDensityCompact ? "lg:w-10" : "lg:w-11",
          )}
        >
        <button
          type="button"
          className={cn(
            "group flex select-none flex-col items-center transition max-lg:w-11 max-lg:rounded-2xl lg:hover:bg-white/10 focus-visible:bg-white/15 focus-visible:outline-none",
            reelDensityMinimal ? "gap-0.5 lg:py-2" : "gap-0.5 lg:gap-1 lg:py-2.5",
            liked && "lg:bg-primary/40 lg:hover:bg-primary/50",
          )}
          onClick={() => {
            pulseLikeButton();
            applyLikeDislike("like");
          }}
          disabled={likeBusy}
          aria-pressed={liked}
          aria-label={liked ? "Unlike" : "Like"}
        >
          <span
            ref={reelLikeIconRef}
            data-reel-like-target=""
            className={cn(
              "flex items-center justify-center rounded-full transition group-active:scale-90 max-lg:size-8",
              liked && "max-lg:bg-primary/40",
              likeBusy && "opacity-70",
              likeButtonPop && "reel-like-target-pop",
            )}
          >
            {likeBusy ? (
              <Loader2 className={cn(reelIconSize, "shrink-0 animate-spin")} aria-hidden />
            ) : (
              <ThumbsUp
                key={liked ? "liked" : "unliked"}
                className={cn(
                  reelIconSize,
                  "shrink-0 transition-colors duration-150",
                  liked && "fill-current",
                  likeButtonPop && "action-like-pop",
                )}
                aria-hidden
              />
            )}
          </span>
          <span key={likeCount} className={cn(reelLabelClass, "action-count-pop")}>
            {formatNumber(likeCount)}
          </span>
        </button>
        <span aria-hidden className="mx-2 h-px bg-white/15 max-lg:hidden" />
        <button
          type="button"
          className={cn(
            "group flex select-none flex-col items-center transition max-lg:w-11 max-lg:rounded-2xl lg:hover:bg-white/10 focus-visible:bg-white/15 focus-visible:outline-none",
            reelDensityMinimal ? "gap-0.5 lg:py-2" : "gap-0.5 lg:gap-1 lg:py-2.5",
            disliked && "lg:bg-destructive/30 lg:hover:bg-destructive/40",
          )}
          onClick={() => applyLikeDislike("dislike")}
          disabled={dislikeBusy}
          aria-pressed={disliked}
          aria-label={disliked ? "Remove dislike" : "Dislike"}
        >
          <span
            className={cn(
              "flex items-center justify-center rounded-full transition group-active:scale-90 max-lg:size-8",
              disliked && "max-lg:bg-destructive/30",
              dislikeBusy && "opacity-70",
            )}
          >
            {dislikeBusy ? (
              <Loader2 className={cn(reelIconSize, "shrink-0 animate-spin")} aria-hidden />
            ) : (
              <ThumbsDown
                className={cn(reelIconSize, "shrink-0", disliked && "fill-current")}
                aria-hidden
              />
            )}
          </span>
          {reelAuxLabel("Dislike")}
        </button>
        </div>
      ) : null}

      {howLikesDislikeComments ? (
        <button
          type="button"
          className={cn(
            "group flex select-none flex-col items-center",
            reelHit,
            reelDensityMinimal ? "gap-0.5" : "gap-0.5 lg:gap-1",
          )}
          onClick={openComments}
          aria-label="View comments"
        >
          <span className={cn(reelIconBtn, "group-active:scale-90")}>
            <MessageCircle className={cn(reelIconSize, "shrink-0")} aria-hidden />
          </span>
          <span className={reelLabelClass}>{formatNumber(commentCount)}</span>
        </button>
      ) : null}

      {onAskToggle ? (
        <button
          // Marks it as an Ask launcher, so closing the panel returns focus here.
          data-ask-launcher=""
          type="button"
          className={cn("group flex select-none flex-col items-center", reelHit, reelDensityMinimal ? "gap-0.5" : "gap-1.5")}
          onClick={onAskToggle}
          aria-expanded={askOpen}
          aria-controls="ask-dock"
          aria-label={askOpen ? "Close Ask" : "Ask about this reel"}
          title="Ask about this reel"
        >
          <span className={cn(reelIconBtn, "group-active:scale-90", askOpen && "bg-white text-black ring-0 hover:bg-white/90")}>
            <MessageCircleQuestionMark className={cn(reelIconSize, "shrink-0")} aria-hidden />
          </span>
        </button>
      ) : null}

      <button
        type="button"
        className={cn(
          "group flex select-none flex-col items-center",
          reelHit,
          reelDensityMinimal ? "gap-0.5" : "gap-1.5",
        )}
        onClick={openReelShare}
        disabled={shareBusy}
        aria-label="Share"
      >
        <span className={cn(reelIconBtn, "group-active:scale-90")}>
          {shareBusy ? (
            <Loader2 className={cn(reelIconSize, "shrink-0 animate-spin")} aria-hidden />
          ) : (
            <Share2 className={cn(reelIconSize, "shrink-0")} aria-hidden />
          )}
        </span>
        {reelAuxLabel("Share")}
      </button>

      <button
        type="button"
        className={cn(
          "group flex select-none flex-col items-center",
          reelHit,
          reelDensityMinimal ? "gap-0.5" : "gap-1.5",
        )}
        onClick={() => void toggleSave()}
        disabled={saveBusy}
        aria-pressed={saved}
        aria-label={saveLabel}
      >
        <span className={cn(reelIconBtn, "group-active:scale-90", saved && "bg-white text-black ring-0 hover:bg-white/90")}>
          {saveIcon(reelIconSize)}
        </span>
        {reelAuxLabel(saveLabel)}
      </button>

      {/* Remix is not built yet. The audio-art tile below still reaches the
          sound page, so pulling this only removes the promise of an action the
          app cannot perform. */}

      {moreDropdown}

      {reelAudioArt ? (
        // Interactive: the art links to the sound page (no aria-hidden).
        <div
          className={cn(
            "mt-0.5 shrink-0 overflow-hidden rounded-lg ring-1 ring-white/40 shadow-[0_2px_8px_rgba(0,0,0,0.6)]",
            "size-7",
            reelDensityMinimal ? "lg:size-7" : reelDensityCompact ? "lg:size-8" : "lg:size-9",
          )}
        >
          {reelAudioArt}
        </div>
      ) : null}
    </div>
  );

  const reelRow = (
    <div className="flex flex-col items-center gap-5">
      {howLikesDislikeComments ? likeDislikeSegment : null}

      {howLikesDislikeComments && (
      <button
        type="button"
        className={cn(
          isReel ? "flex flex-col items-center gap-1" : cn(pillOuter, "flex-col gap-1 py-2.5"),
        )}
        onClick={openComments}
        aria-label="View comments"
      >
        {isReel ? (
          <>
            <span className={reelIconBtn}>
              <MessageCircle className="h-[1.125rem] w-[1.125rem] shrink-0" aria-hidden />
            </span>
            <span className={reelLabelClass}>{formatNumber(commentCount)}</span>
          </>
        ) : (
          <>
            <MessageCircle className="h-[1.125rem] w-[1.125rem] shrink-0" aria-hidden />
            <span className={cn(countClass, "text-[11px] leading-none")}>{formatNumber(commentCount)}</span>
          </>
        )}
      </button>
      )}

      {moreDropdown}
    </div>
  );

  return (
    <>
      {isShortsShelf ? moreDropdown : isReel ? (instagramStyle ? instagramReelRow : reelRow) : defaultRow}

      {suppressCommentsUi ? null : isMobile ? (
        /**
         * The app's comments sheet: it opens at the half detent with the video
         * still in view, drags up to full height and down to close from
         * anywhere on it, and keeps the composer at the foot of what is showing.
         */
        <NativeSheet open={commentsPanelOpen} onOpenChange={setCommentsPanelOpen}>
          <NativeSheetContent
            id="watch-comments-drawer"
            fill
            title={
              <span className="flex items-baseline gap-2">
                Comments
                {commentCount > 0 ? <span className="text-sm font-normal text-muted-foreground">{formatNumber(commentCount)}</span> : null}
              </span>
            }
            bodyClassName="border-t border-border/60"
          >
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {commentsPanelOpen ? (
                <CommentSection
                  key={`${fileId}-${highlightCommentId ?? ""}`}
                  fileId={fileId}
                  fileUniqueId={uniqueId}
                  fileCreatedAt={fileCreatedAt}
                  fileIsAdult={isAdult}
                  currentUserId={currentUserId ?? undefined}
                  fileOwnerId={fileOwnerId}
                  commentsEnabled={commentsEnabled}
                  highlightCommentId={highlightCommentId}
                  fillHeight
                  className="min-h-0 flex-1"
                  onCountDelta={onCommentCountDelta}
                />
              ) : null}
            </div>
          </NativeSheetContent>
        </NativeSheet>
      ) : (
        <Dialog open={commentsPanelOpen} onOpenChange={setCommentsPanelOpen}>
          <DialogContent
            showCloseButton
            className="flex h-[min(90vh,720px)] w-[calc(100vw-1.5rem)] max-w-xl flex-col gap-0 overflow-hidden p-0 sm:max-w-xl"
          >
            <div className="flex min-h-0 flex-1 flex-col px-3 py-2">
              {commentsPanelOpen ? (
                <CommentSection
                  key={`${fileId}-${highlightCommentId ?? ""}`}
                  fileId={fileId}
                  fileUniqueId={uniqueId}
                  fileCreatedAt={fileCreatedAt}
                  fileIsAdult={isAdult}
                  currentUserId={currentUserId ?? undefined}
                  fileOwnerId={fileOwnerId}
                  commentsEnabled={commentsEnabled}
                  highlightCommentId={highlightCommentId}
                  fillHeight
                  className="min-h-0 flex-1"
                  onCountDelta={onCommentCountDelta}
                />
              ) : null}
            </div>
          </DialogContent>
        </Dialog>
      )}

      <ShareModal
        open={shareModalOpen}
        onOpenChange={setShareModalOpen}
        shareUrl={buildPageShareUrl(pagePathForShare, resolveShareSeconds())}
        currentTime={currentTime}
      />
      <ReportDialog
        open={reportOpen}
        onOpenChange={setReportOpen}
        targetType="file"
        targetId={uniqueId}
      />
    </>
  );
}
