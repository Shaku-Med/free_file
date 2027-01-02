import type { ReactNode } from "react";
import { RotateCw, X } from "lucide-react";
import { Tabs } from "radix-ui";
import { CreatorReels } from "~/routes/reel/components/CreatorReels";
import { cn } from "~/lib/utils";
import { formatNumber } from "~/lib/utils/formatNumber";

export type ReelPanelTab = "comments" | "creator";

interface ReelSidePanelProps {
  tab: ReelPanelTab;
  onTabChange: (tab: ReelPanelTab) => void;
  onClose: () => void;
  onReload: () => void;
  reloading: boolean;
  commentCount: number;
  comments: ReactNode;
  ownerId?: string;
  ownerUsername?: string;
  currentUniqueId?: string;
}

const ICON_BUTTON =
  "flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 disabled:hover:bg-transparent";
const TAB =
  "flex h-8 items-center gap-1.5 rounded-full px-3.5 text-sm font-semibold text-foreground transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=active]:bg-accent";

/** The desktop reel page's floating panel: the playing reel's comments, and more from its creator. */
export function ReelSidePanel({
  tab,
  onTabChange,
  onClose,
  onReload,
  reloading,
  commentCount,
  comments,
  ownerId,
  ownerUsername,
  currentUniqueId,
}: ReelSidePanelProps) {
  return (
    <Tabs.Root
      value={tab}
      onValueChange={(next) => onTabChange(next === "creator" ? "creator" : "comments")}
      className="flex h-full flex-col"
    >
      <div className="flex shrink-0 items-center gap-1 px-3 py-3">
        <Tabs.List className="flex gap-1">
          <Tabs.Trigger value="comments" className={TAB}>
            Comments
            {commentCount > 0 ? (
              <span className="font-normal tabular-nums text-muted-foreground">{formatNumber(commentCount)}</span>
            ) : null}
          </Tabs.Trigger>
          {ownerId ? (
            <Tabs.Trigger value="creator" className={TAB}>
              Creator reels
            </Tabs.Trigger>
          ) : null}
        </Tabs.List>
        <div className="ml-auto flex items-center">
          {tab === "comments" ? (
            <button type="button" onClick={onReload} disabled={reloading} aria-label="Reload comments" className={ICON_BUTTON}>
              <RotateCw className={cn("size-4", reloading && "animate-spin")} />
            </button>
          ) : null}
          <button type="button" onClick={onClose} aria-label="Close panel" className={ICON_BUTTON}>
            <X className="size-4" />
          </button>
        </div>
      </div>
      <Tabs.Content value="comments" className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {comments}
      </Tabs.Content>
      {ownerId ? (
        <Tabs.Content value="creator" className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <CreatorReels key={ownerId} ownerId={ownerId} ownerUsername={ownerUsername} currentUniqueId={currentUniqueId} />
        </Tabs.Content>
      ) : null}
    </Tabs.Root>
  );
}
