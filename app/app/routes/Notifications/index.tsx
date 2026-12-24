import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { Chip } from "~/components/FeedChipBar";
import NotificationRow, { NotificationSkeleton } from "~/components/Notifications/NotificationRow";
import { Button } from "~/components/ui/button";
import { useFileContext } from "~/lib/Context/Context";
import { NOTIFICATION_KINDS, groupNotifications, type NotificationKind } from "~/lib/notifications/notifications";
import { useNotifications } from "~/lib/notifications/useNotifications";

const KINDS = Object.keys(NOTIFICATION_KINDS) as NotificationKind[];
const PAGE_SIZE = 30;

export default function NotificationsPage() {
  const { userId } = useFileContext();
  const navigate = useNavigate();
  const [kind, setKind] = useState<NotificationKind | null>(null);
  const { items, status, hasMore, loadingMore, load, loadMore, reset, markRead } = useNotifications(PAGE_SIZE, kind);
  const sections = useMemo(() => groupNotifications(items), [items]);

  useEffect(() => {
    if (!userId) {
      navigate("/auth/login");
      return;
    }
    void load();
  }, [userId, navigate, load]);

  const pick = (next: NotificationKind | null) => {
    if (next === kind) return;
    reset();
    setKind(next);
  };

  if (!userId) return null;

  return (
    <div className="mx-auto min-h-screen max-w-2xl px-1 py-6 sm:px-4">
      <div className="flex h-9 items-center justify-between px-3">
        <h1 className="text-xl font-semibold text-foreground">Notifications</h1>
        {items.some((n) => !n.read) ? (
          <Button variant="ghost" size="sm" onClick={() => markRead("all")}>
            Mark all read
          </Button>
        ) : null}
      </div>

      <div role="group" aria-label="Show" className="mt-4 flex gap-2 overflow-x-auto px-3 [scrollbar-width:none]">
        <Chip active={kind === null} onClick={() => pick(null)}>
          All
        </Chip>
        {KINDS.map((k) => (
          <Chip key={k} active={kind === k} onClick={() => pick(k)}>
            {k}
          </Chip>
        ))}
      </div>

      <div className="mt-6">
        {status === "loading" ? (
          <NotificationSkeleton rows={6} />
        ) : status === "error" ? (
          <div className="py-16 text-center">
            <p className="text-sm text-muted-foreground">Couldn't load your notifications.</p>
            <Button
              variant="outline"
              size="sm"
              className="mt-4"
              onClick={() => {
                reset();
                void load();
              }}
            >
              Try again
            </Button>
          </div>
        ) : !items.length ? (
          <p className="py-16 text-center text-sm text-muted-foreground">
            {kind ? "Nothing here yet." : "No notifications yet. Likes, comments and new subscribers show up here."}
          </p>
        ) : (
          <div className="space-y-7">
            {sections.map(({ label, groups }) => (
              <section key={label}>
                <h2 className="mb-2 px-3 text-sm font-medium text-muted-foreground">{label}</h2>
                <ul className="space-y-1">
                  {groups.map((group) => (
                    <li key={group.key}>
                      <NotificationRow group={group} onRead={markRead} />
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            {hasMore ? (
              <div className="flex justify-center">
                <Button variant="secondary" size="sm" disabled={loadingMore} onClick={() => void loadMore()}>
                  {loadingMore ? "Loading" : "Show older"}
                </Button>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
