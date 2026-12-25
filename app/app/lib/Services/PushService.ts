import { createHash } from "node:crypto";
import type { RequestOptions } from "web-push";
import db from "~/lib/Database/supabase";

export interface PushPayload {
  title: string;
  body: string;
  url: string;
  /** Alerts with the same tag replace each other on the phone. */
  tag?: string;
  /** Replaces the old one without another sound or buzz. */
  quiet?: boolean;
}

let webpush: typeof import("web-push") | null = null;

async function ensureVapid(): Promise<boolean> {
  if (webpush) return true;
  const publicKey = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  if (!publicKey || !privateKey) {
    console.warn("[Push] VAPID keys not configured. Set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY in .env");
    return false;
  }
  try {
    const mod = await import("web-push");
    const wp = mod.default ?? mod;
    wp.setVapidDetails("mailto:jujubelt124@gmail.com", publicKey, privateKey);
    webpush = wp;
    console.log("[Push] VAPID configured successfully");
    return true;
  } catch (err) {
    console.error("[Push] Failed to initialize web-push:", err);
    return false;
  }
}

const TTL_SECONDS = 24 * 60 * 60;
const MAX_DEVICES = 20;

/**
 * Sends an alert to every device the user turned alerts on for, and forgets
 * devices that are gone.
 */
export async function sendPushToUser(userId: string, payload: PushPayload): Promise<void> {
  if (!db || !(await ensureVapid()) || !webpush) return;

  const { data: subs, error } = await db
    .from("push_subscriptions")
    .select("endpoint, p256dh, auth")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(MAX_DEVICES);
  if (error) {
    console.error("[push] subscriptions:", error.message);
    return;
  }
  if (!subs?.length) return;

  const options: RequestOptions = { TTL: TTL_SECONDS, urgency: payload.quiet ? "low" : "normal" };
  // For a phone that is off: the push service keeps only the newest alert per
  // topic. Hashed, since it travels unencrypted.
  if (payload.tag) options.topic = createHash("sha256").update(payload.tag).digest("base64url").slice(0, 32);

  const body = JSON.stringify(payload);
  const gone: string[] = [];
  await Promise.all(
    subs.map(async ({ endpoint, p256dh, auth }: { endpoint: string; p256dh: string; auth: string }) => {
      try {
        await webpush!.sendNotification({ endpoint, keys: { p256dh, auth } }, body, options);
      } catch (e) {
        const status = (e as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) gone.push(endpoint);
        else console.error("[push] send failed:", status ?? (e instanceof Error ? e.message : e));
      }
    }),
  );

  if (gone.length) {
    const { error: cleanupError } = await db.from("push_subscriptions").delete().in("endpoint", gone);
    if (cleanupError) console.error("[push] cleanup:", cleanupError.message);
  }
}
