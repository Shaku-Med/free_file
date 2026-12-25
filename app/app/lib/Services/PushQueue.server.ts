import db from "~/lib/Database/supabase";
import { sendPushToUser } from "~/lib/Services/PushService";
import { headline, linkFor, notificationLabel, type NotificationType } from "~/lib/notifications/notifications";

/**
 * Sends the phone alerts that are due. Which ones, and how far apart, is up to
 * claim_due_pushes in the database, which hands each out only once.
 */
const FLUSH_INTERVAL_MS = 30_000;
const FLUSH_BATCH = 500;
const SEND_AT_ONCE = 20;
/** A creator with a big following is worked through over several flushes. */
const UPLOAD_BATCHES = 10;

let started = false;
let flushing = false;

export function startPushFlusher() {
  if (started) return;
  started = true;
  // Unref'd so it doesn't keep the process alive by itself.
  setInterval(() => void flushDuePushes(), FLUSH_INTERVAL_MS).unref?.();
}

// Alerts still waiting when the server restarts go out without a new like. Not
// in development, which would take them from the live server.
if (process.env.NODE_ENV === "production") startPushFlusher();

interface DuePush {
  recipient: string;
  kind: NotificationType;
  quiet: boolean;
  people: number;
  actor_name: string | null;
  slug: string | null;
  comment: string | null;
}

interface UploadPush {
  recipient: string;
  username: string;
  title: string | null;
  slug: string;
  is_photo: boolean;
  uploads: number;
}

/** Claims one batch and sends it. Returns how many there were. */
async function sendBatch<T>(claim: string, send: (push: T) => Promise<void>): Promise<number> {
  const { data, error } = await db!.rpc(claim, { p_limit: FLUSH_BATCH });
  if (error) throw new Error(`${claim}: ${error.message}`);
  const due: T[] = Array.isArray(data) ? data : [];
  for (let i = 0; i < due.length; i += SEND_AT_ONCE) {
    await Promise.allSettled(due.slice(i, i + SEND_AT_ONCE).map(send));
  }
  return due.length;
}

export async function flushDuePushes(): Promise<void> {
  if (!db || flushing) return;
  flushing = true;
  try {
    await sendBatch("claim_due_pushes", send);
    for (let i = 0; i < UPLOAD_BATCHES; i++) {
      if ((await sendBatch("claim_upload_pushes", sendUpload)) < FLUSH_BATCH) break;
    }
  } catch (e) {
    console.error("[push] flush:", e instanceof Error ? e.message : e);
  } finally {
    flushing = false;
  }
}

function sendUpload({ recipient, username, title, slug, is_photo, uploads }: UploadPush): Promise<void> {
  const label = notificationLabel("channel_upload", is_photo, uploads);
  return sendPushToUser(recipient, {
    title: `${username} ${label}`,
    body: title || "Tap to see it",
    url: linkFor({ type: "channel_upload", username, slug, uploads }),
    tag: `channel_upload:${username}`,
    quiet: true,
  });
}

function send(push: DuePush): Promise<void> {
  const names = push.actor_name ? [push.actor_name] : [];
  return sendPushToUser(push.recipient, {
    title: "Memories",
    body: `${headline(names, push.people)} ${notificationLabel(push.kind)}`,
    url: linkFor({ type: push.kind, username: push.people === 1 ? push.actor_name : null, slug: push.slug, commentId: push.comment }),
    // A newer alert about the same thing takes the old one's place on the
    // screen, and a quiet one does it without another buzz.
    tag: `${push.kind}:${push.slug ?? "channel"}`,
    quiet: push.quiet,
  });
}
