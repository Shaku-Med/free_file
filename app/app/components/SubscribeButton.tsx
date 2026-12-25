import { useState, useCallback, useEffect } from "react";
import { useNavigate } from "react-router";
import { Bell, BellOff, ChevronDown, Loader2, UserMinus } from "lucide-react";
import { cn } from "~/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { toast } from "~/components/ui/sonner";
import { playbackPositionField } from "~/lib/playback/positionRegistry";
import { notifySubscriptionsChanged } from "~/lib/subscriptionEvents";

interface SubscribeButtonProps {
  channelId: string;
  /** File being watched when this was clicked. Ranking signal only, optional. */
  contextFileId?: string | null;
  currentUserId: string | null;
  initialSubscribed: boolean;
  initialNotify: boolean;
  initialCount: number;
  isOwner?: boolean;
  compact?: boolean;
  /** Label for the unsubscribed state (e.g. "Follow" on reels). Defaults to "Subscribe". */
  label?: string;
  /**
   * When true, render nothing once subscribed (e.g. reels: to unsubscribe you go to the
   * creator's profile). Avoids exposing an unsubscribe control in the feed.
   */
  hideWhenSubscribed?: boolean;
  /** Fires when toggle succeeds and the server returns an updated subscriber count. */
  onSubscriberCountChange?: (subscriberCount: number) => void;
}

export function formatSubscriberCount(count: number): string {
  if (count < 1000) return String(count);
  if (count < 1_000_000) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}K`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

export default function SubscribeButton({
  channelId,
  contextFileId = null,
  currentUserId,
  initialSubscribed,
  initialNotify,
  initialCount,
  isOwner = false,
  compact = false,
  label = "Subscribe",
  hideWhenSubscribed = false,
  onSubscriberCountChange,
}: SubscribeButtonProps) {
  const navigate = useNavigate();
  const [subscribed, setSubscribed] = useState(initialSubscribed);
  const [notify, setNotify] = useState(initialNotify);
  const [count, setCount] = useState(initialCount);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setSubscribed(initialSubscribed);
    setNotify(initialNotify);
    setCount(initialCount);
  }, [initialSubscribed, initialNotify, initialCount]);

  const requireAuth = useCallback(() => {
    const next = typeof window !== "undefined" ? window.location.pathname + window.location.search : "/";
    navigate(`/auth/login?redirect=${encodeURIComponent(next)}`);
  }, [navigate]);

  const handleToggle = useCallback(async () => {
    if (!currentUserId) { requireAuth(); return; }
    setBusy(true);
    try {
      const res = await fetch("/api/subscriptions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          channel_id: channelId,
          action: "toggle",
          ...(contextFileId ? { fileId: contextFileId, ...playbackPositionField(contextFileId) } : {}),
        }),
      });
      if (res.status === 401) { requireAuth(); return; }
      const json = await res.json();
      if (json.success) {
        setSubscribed(json.subscribed);
        notifySubscriptionsChanged();
        if (typeof json.subscriber_count === "number") {
          setCount(json.subscriber_count);
          onSubscriberCountChange?.(json.subscriber_count);
        } else {
          setCount((c) => {
            const next = json.subscribed ? c + 1 : Math.max(0, c - 1);
            onSubscriberCountChange?.(next);
            return next;
          });
        }
        if (json.subscribed) setNotify(true);
      } else {
        toast.error("That didn't save. Try again.");
      }
    } catch {
      toast.error("That didn't save. Try again.");
    } finally { setBusy(false); }
  }, [channelId, contextFileId, currentUserId, requireAuth, onSubscriberCountChange]);

  const setAlerts = async (next: boolean) => {
    setNotify(next);
    try {
      const res = await fetch("/api/subscriptions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ channel_id: channelId, action: "set_alerts", alerts: next }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch {
      setNotify(!next);
      toast.error("That didn't save. Try again.");
    }
  };

  if (isOwner) return null;
  // Reel/feed mode: once subscribed there's no inline unsubscribe — hide entirely.
  if (hideWhenSubscribed && subscribed) return null;

  const iconSize = compact ? "w-3.5 h-3.5" : "w-4 h-4";

  // Not subscribed  single rounded pill
  if (!subscribed) {
    return (
      <button
        type="button"
        disabled={busy}
        onClick={handleToggle}
        className={cn(
          "inline-flex shrink-0 items-center gap-1.5 rounded-full font-medium bg-foreground text-background hover:bg-foreground/80 transition-colors disabled:opacity-60",
          compact ? "px-3 py-1 text-xs" : "px-4 py-2 text-sm"
        )}
      >
        {busy ? <Loader2 className={cn(iconSize, "animate-spin")} /> : label}
      </button>
    );
  }

  const AlertIcon = notify ? Bell : BellOff;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        type="button"
        disabled={busy}
        aria-label={notify ? "Subscribed" : "Subscribed, muted"}
        className={cn(
          "inline-flex shrink-0 items-center gap-1.5 rounded-full bg-muted font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-60",
          compact ? "px-3 py-1 text-xs" : "px-4 py-2 text-sm",
        )}
      >
        {busy ? <Loader2 className={cn(iconSize, "animate-spin")} /> : <AlertIcon className={cn(iconSize, "shrink-0")} />}
        Subscribed
        <ChevronDown className={cn(compact ? "size-3" : "size-3.5", "shrink-0 opacity-60")} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        <DropdownMenuItem className="cursor-pointer" onSelect={() => void setAlerts(!notify)}>
          {notify ? <BellOff /> : <Bell />}
          {notify ? "Mute" : "Unmute"}
        </DropdownMenuItem>
        <DropdownMenuItem className="cursor-pointer" onSelect={() => void handleToggle()}>
          <UserMinus /> Unsubscribe
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
