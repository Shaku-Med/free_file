import type { ComponentProps } from "react";
import { Link } from "react-router";
import { AtSign, CircleCheck, Heart, MessageCircle, Play, Reply, ThumbsUp, TriangleAlert, UserPlus } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "~/components/ui/avatar";
import { cn } from "~/lib/utils";
import { formatTimeAgo } from "~/lib/formatTimeAgo";
import { formatExactDate } from "~/lib/utils/formatExactDate";
import { getProfilePicUrl } from "~/lib/utils/profilePic";
import {
  headline,
  isUploadNotification,
  linkFor,
  notificationLabel,
  type NotificationGroup,
  type NotificationPerson,
  type NotificationType,
} from "~/lib/notifications/notifications";
import VideoCard from "~/routes/Home/components/VideoCard";
import type { FileType } from "~/lib/types";

const ICONS: Record<NotificationType, typeof Heart> = {
  file_like: Heart,
  file_comment: MessageCircle,
  comment_reply: Reply,
  comment_like: ThumbsUp,
  comment_mention: AtSign,
  new_subscriber: UserPlus,
  channel_upload: Play,
  upload_ready: CircleCheck,
  upload_failed: TriangleAlert,
};

function Face({ person, className }: { person: NotificationPerson; className: string }) {
  return (
    <Avatar className={className}>
      <AvatarImage src={person.profile_pic ? getProfilePicUrl(person.profile_pic) : undefined} alt="" />
      <AvatarFallback className="text-xs">{person.username.charAt(0).toUpperCase()}</AvatarFallback>
    </Avatar>
  );
}

function Faces({ type, people }: { type: NotificationType; people: NotificationPerson[] }) {
  const Icon = ICONS[type];
  if (!people.length) {
    return (
      <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-muted text-foreground">
        <Icon className="size-5" strokeWidth={1.9} aria-hidden />
      </span>
    );
  }
  const [first, second] = people;
  return (
    <span className="relative size-11 shrink-0" aria-hidden>
      {second ? <Face person={second} className="absolute right-0 top-0 size-7" /> : null}
      <Face
        person={first}
        className={second ? "absolute bottom-0 left-0 size-7 ring-2 ring-card" : "size-11"}
      />
      <span className="absolute -bottom-1 -right-1 flex size-5 items-center justify-center rounded-full bg-secondary text-secondary-foreground ring-2 ring-card">
        <Icon className="size-3" strokeWidth={2.2} />
      </span>
    </span>
  );
}

/** One line of news, used by the bell and the notifications page. */
export default function NotificationRow({ group, onRead, className, onClick, ...rest }: {
  group: NotificationGroup;
  onRead: (ids: string[]) => void;
} & Omit<ComponentProps<typeof Link>, "to" | "children">) {
  const { latest, people, count, uploads, unreadIds } = group;
  const { type, file } = latest;
  const unread = unreadIds.length > 0;
  const label = notificationLabel(type, Boolean(file?.file_type?.startsWith("image/")), uploads);
  return (
    <Link
      {...rest}
      to={linkFor({ type, username: people[0]?.username, slug: file?.unique_id, commentId: latest.comment_id, uploads })}
      onClick={(e) => {
        onRead(unreadIds);
        onClick?.(e);
      }}
      className={cn(
        "flex items-center gap-3.5 rounded-xl px-3 py-3 text-left outline-none transition-colors hover:bg-accent focus-visible:bg-accent",
        unread && "bg-accent/80",
        className,
      )}
    >
      <Faces type={type} people={people} />
      <span className="min-w-0 flex-1">
        <span className="line-clamp-3 text-sm leading-snug text-foreground [overflow-wrap:anywhere]">
          {isUploadNotification(type) ? (
            <span className="font-medium">{label}</span>
          ) : (
            <>
              <span className="font-medium">{headline(people.map((p) => p.username), count)}</span> {label}
            </>
          )}
        </span>
        <span className="mt-1 flex min-w-0 gap-1.5 text-xs text-muted-foreground">
          <time dateTime={latest.created_at} title={formatExactDate(latest.created_at)} className="shrink-0">
            {formatTimeAgo(latest.created_at)}
          </time>
          {file?.file_title ? (
            <>
              <span aria-hidden>·</span>
              <span className="truncate">{file.file_title}</span>
            </>
          ) : null}
        </span>
        {unread ? <span className="sr-only">Unread</span> : null}
      </span>
      {file ? (
        <span className="block h-11 w-[4.875rem] shrink-0">
          <VideoCard data={{ ...file, id: file.unique_id } as FileType} layout="notificationThumb" />
        </span>
      ) : null}
    </Link>
  );
}

export function NotificationSkeleton({ rows }: { rows: number }) {
  return (
    <div role="status" aria-label="Loading notifications">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-3.5 px-3 py-3">
          <span className="size-11 shrink-0 animate-pulse rounded-full bg-muted" />
          <span className="flex-1 space-y-2">
            <span className="block h-3.5 w-3/5 animate-pulse rounded bg-muted" />
            <span className="block h-3 w-1/4 animate-pulse rounded bg-muted" />
          </span>
          <span className="h-11 w-[4.875rem] shrink-0 animate-pulse rounded-md bg-muted" />
        </div>
      ))}
    </div>
  );
}
