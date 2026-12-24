import { useCallback, useEffect, useRef, useState } from "react";
import type { NotificationItem, NotificationKind } from "~/lib/notifications/notifications";

const UNREAD_EVENT = "notifications:unread";
const UNREAD_REFRESH_MS = 5 * 60 * 1000;

async function call(query: string, init?: RequestInit) {
  const res = await fetch(`/api/notifications${query}`, { credentials: "include", ...init });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  // Whoever asked, the bell's number follows.
  window.dispatchEvent(new CustomEvent<number>(UNREAD_EVENT, { detail: Number(body.unreadCount) || 0 }));
  return body;
}

/** The number on the bell. Asked again on every page change, and now and then while the tab is on screen. */
export function useUnreadCount(userId: string | null | undefined, pathname: string): number {
  const [count, setCount] = useState(0);

  useEffect(() => {
    const onCount = (e: Event) => setCount((e as CustomEvent<number>).detail);
    window.addEventListener(UNREAD_EVENT, onCount);
    return () => window.removeEventListener(UNREAD_EVENT, onCount);
  }, []);

  useEffect(() => {
    if (!userId) return;
    const refresh = () => {
      if (!document.hidden) void call("?count=1").catch(() => {});
    };
    refresh();
    const id = window.setInterval(refresh, UNREAD_REFRESH_MS);
    return () => window.clearInterval(id);
  }, [userId, pathname]);

  return userId ? count : 0;
}

type Status = "loading" | "ready" | "error";

/** A list of notifications that loads in pages. Nothing is asked for until load(). */
export function useNotifications(limit: number, kind: NotificationKind | null = null) {
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [status, setStatus] = useState<Status>("loading");
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  // An answer for the filter before this one must not land in this one.
  const latest = useRef(0);

  const load = useCallback(async () => {
    const turn = ++latest.current;
    setLoadingMore(false);
    try {
      const body = await call(`?${new URLSearchParams({ limit: String(limit), ...(kind && { kind }) })}`);
      if (turn !== latest.current) return;
      setItems(body.items);
      setHasMore(body.hasMore);
      setStatus("ready");
    } catch {
      if (turn === latest.current) setStatus((s) => (s === "ready" ? s : "error"));
    }
  }, [limit, kind]);

  const reset = useCallback(() => {
    setItems([]);
    setStatus("loading");
  }, []);

  const loadMore = async () => {
    const before = items.at(-1)?.created_at;
    if (!before || loadingMore) return;
    const turn = latest.current;
    setLoadingMore(true);
    try {
      const body = await call(`?${new URLSearchParams({ limit: String(limit), before, ...(kind && { kind }) })}`);
      if (turn !== latest.current) return;
      setItems((prev) => {
        const known = new Set(prev.map((n) => n.id));
        return [...prev, ...(body.items as NotificationItem[]).filter((n) => !known.has(n.id))];
      });
      setHasMore(body.hasMore);
    } catch {
      // The button stays, so it can be pressed again.
    } finally {
      if (turn === latest.current) setLoadingMore(false);
    }
  };

  const markRead = (ids: string[] | "all") => {
    if (!ids.length) return;
    setItems((prev) => prev.map((n) => (ids === "all" || ids.includes(n.id) ? { ...n, read: true } : n)));
    void call("", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(ids === "all" ? { all: true } : { ids: ids.slice(0, 50) }),
      // The tap that marks it read also leaves the page.
      keepalive: true,
    }).catch(() => {});
  };

  return { items, status, hasMore, loadingMore, load, loadMore, reset, markRead };
}
