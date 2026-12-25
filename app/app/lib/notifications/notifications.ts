export type NotificationType =
  | "file_like"
  | "file_comment"
  | "comment_reply"
  | "comment_like"
  | "comment_mention"
  | "new_subscriber"
  // About the viewer's own upload, written by uploadNotifications.server.
  | "upload_ready"
  | "upload_failed";

/** The filters on the notifications page. */
export const NOTIFICATION_KINDS = {
  Comments: ["file_comment", "comment_reply", "comment_mention"],
  Likes: ["file_like", "comment_like"],
  Subscribers: ["new_subscriber"],
  Uploads: ["upload_ready", "upload_failed"],
} satisfies Record<string, NotificationType[]>;

export type NotificationKind = keyof typeof NOTIFICATION_KINDS;

export interface NotificationPerson {
  username: string;
  profile_pic: string | null;
}

/** One notification as /api/notifications sends it. */
export interface NotificationItem {
  id: string;
  type: NotificationType;
  created_at: string;
  read: boolean;
  /** Everyone in it; people holds only the latest three. */
  count: number;
  people: NotificationPerson[];
  comment_id: string | null;
  file: {
    unique_id: string;
    file_title: string | null;
    default_thumbnail: string | null;
    file_type: string | null;
    endpoint: string | null;
    created_at: string;
    filename: string;
    is_adult: boolean | null;
  } | null;
}

export interface NotificationGroup {
  key: string;
  latest: NotificationItem;
  count: number;
  people: NotificationPerson[];
  unreadIds: string[];
}

export function notificationLabel(type: NotificationType, isPhoto = false): string {
  const post = isPhoto ? "photo" : "video";
  switch (type) {
    case "file_like":
      return `liked your ${post}`;
    case "file_comment":
      return `commented on your ${post}`;
    case "comment_reply":
      return "replied to your comment";
    case "comment_like":
      return "liked your comment";
    case "comment_mention":
      return "mentioned you in a comment";
    case "new_subscriber":
      return "subscribed to your channel";
    case "upload_ready":
      return "Your upload is ready";
    case "upload_failed":
      return "Your upload could not be processed";
  }
}

export const isUploadNotification = (type: NotificationType) => type === "upload_ready" || type === "upload_failed";

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

/** "ann", "ann and bob", "ann, bob and 1.2K others". */
export function headline(names: string[], count: number): string {
  if (!names.length) return count > 1 ? `${compact.format(count)} people` : "Someone";
  const shown = names.slice(0, 2);
  const others = count - shown.length;
  if (others <= 0) return shown.join(" and ");
  return `${shown.join(", ")} and ${compact.format(others)} other${others === 1 ? "" : "s"}`;
}

export function linkFor(n: { type: NotificationType; username?: string | null; slug?: string | null; commentId?: string | null }): string {
  if (n.type === "new_subscriber") return n.username ? `/profile/${encodeURIComponent(n.username)}` : "/notifications";
  if (!n.slug) return "/notifications";
  const comment = n.commentId ? `?comment=${encodeURIComponent(n.commentId)}` : "";
  return `/${encodeURIComponent(n.slug)}${comment}`;
}

/** What makes two notifications the same news. Replies and uploads always stand alone. */
function sameNews(n: NotificationItem): string {
  if (n.type === "new_subscriber") return n.type;
  if (n.type === "comment_like" && n.comment_id) return `${n.type}|${n.comment_id}`;
  if (n.type === "comment_reply" || isUploadNotification(n.type) || !n.file) return n.id;
  return `${n.type}|${n.file.unique_id}`;
}

const SECTIONS = ["Today", "Yesterday", "This week", "Earlier"];

function sectionOf(createdAt: string, now: Date): string {
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  // Rounded, since a day the clocks change isn't 24 hours long.
  const days = Math.round((day(now) - day(new Date(createdAt))) / 86_400_000);
  if (days <= 0) return SECTIONS[0];
  if (days === 1) return SECTIONS[1];
  return days < 7 ? SECTIONS[2] : SECTIONS[3];
}

/**
 * Sorts notifications into days, newest first. The database already joins what
 * is unread; this joins it with what was read before about the same thing.
 */
export function groupNotifications(items: NotificationItem[], now = new Date()) {
  const sections = new Map<string, Map<string, NotificationGroup>>();
  for (const item of [...items].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))) {
    const label = sectionOf(item.created_at, now);
    const groups = sections.get(label) ?? new Map<string, NotificationGroup>();
    sections.set(label, groups);
    const key = sameNews(item);
    const group = groups.get(key) ?? { key: `${label}|${key}`, latest: item, count: 0, people: [], unreadIds: [] };
    groups.set(key, group);
    const fresh = item.people.filter((p) => !group.people.some((q) => q.username === p.username));
    // Someone already in the group isn't one more person.
    group.count += item.count - (item.people.length - fresh.length);
    group.people.push(...fresh);
    if (!item.read) group.unreadIds.push(item.id);
  }
  return SECTIONS.filter((label) => sections.has(label)).map((label) => ({ label, groups: [...sections.get(label)!.values()] }));
}
