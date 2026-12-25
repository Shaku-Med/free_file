import { useMemo, useState } from "react";
import { Link } from "react-router";
import { Bell } from "lucide-react";
import NotificationRow, { NotificationSkeleton } from "~/components/Notifications/NotificationRow";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip";
import { groupNotifications } from "~/lib/notifications/notifications";
import { useNotifications } from "~/lib/notifications/useNotifications";
import { cn } from "~/lib/utils";

export function NotificationsDropdown({ unreadCount, iconBtn }: { unreadCount: number; iconBtn: string }) {
  const [open, setOpen] = useState(false);
  const { items, status, load, reset, markRead } = useNotifications(15);
  const sections = useMemo(() => groupNotifications(items), [items]);

  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) return;
        if (status === "error") reset();
        void load();
      }}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger
            type="button"
            className={cn(iconBtn, "relative")}
            aria-label={unreadCount > 0 ? `Notifications, ${unreadCount} unread` : "Notifications"}
          >
            <Bell className="h-[1.05rem] w-[1.05rem] sm:h-[1.15rem] sm:w-[1.15rem]" strokeWidth={2.25} />
            {unreadCount > 0 ? (
              <span className="absolute right-0.5 top-0.5 flex h-[1.125rem] min-w-[1.125rem] items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold leading-none text-primary-foreground">
                {unreadCount > 99 ? "99+" : unreadCount}
              </span>
            ) : null}
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">Notifications</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-[min(100vw-1.5rem,26rem)] p-0">
        <div className="flex h-12 items-center justify-between border-b border-border pl-4 pr-2">
          <span className="text-sm font-semibold">Notifications</span>
          {unreadCount > 0 ? (
            <Button type="button" variant="ghost" size="sm" onClick={() => markRead("all")}>
              Mark all read
            </Button>
          ) : null}
        </div>
        <div className="max-h-[min(30rem,65vh)] overflow-y-auto overscroll-contain p-1.5">
          {status === "loading" ? (
            <NotificationSkeleton rows={4} />
          ) : status === "error" ? (
            <p className="px-3 py-10 text-center text-sm text-muted-foreground">Couldn't load your notifications.</p>
          ) : !items.length ? (
            <p className="px-3 py-10 text-center text-sm text-muted-foreground">No notifications yet.</p>
          ) : (
            sections.map(({ label, groups }) => (
              <div key={label} className="space-y-0.5 pb-2">
                <p className="px-3 pb-1 pt-2 text-xs font-medium text-muted-foreground">{label}</p>
                {groups.map((group) => (
                  // Phone menus fix the height of a plain item; these are taller.
                  <DropdownMenuItem
                    key={group.key}
                    asChild
                    className="h-auto cursor-pointer gap-3.5 rounded-xl border-t-0! px-3 py-3"
                  >
                    <NotificationRow group={group} onRead={markRead} />
                  </DropdownMenuItem>
                ))}
              </div>
            ))
          )}
        </div>
        <div className="border-t border-border p-1.5">
          <DropdownMenuItem asChild className="cursor-pointer justify-center rounded-lg py-2 text-sm font-medium">
            <Link to="/notifications">See all</Link>
          </DropdownMenuItem>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
