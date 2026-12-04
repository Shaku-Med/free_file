import { isAuthenticated } from "~/lib/Security/Password";

/**
 * Whether a user id is listed in ADMIN_USER_IDS (comma separated). Read per
 * call and fails closed: a missing or empty variable means nobody is an admin.
 */
export function isAdminId(userId: string | null | undefined): boolean {
  if (!userId) return false;
  const allowed = (process.env.ADMIN_USER_IDS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return allowed.includes(String(userId).toLowerCase());
}

/** The signed-in viewer's id when they are an admin, otherwise null. */
export async function adminUserId(request: Request): Promise<string | null> {
  const user = await isAuthenticated(request, ["id"]).catch(() => null);
  const id = user?.id ? String(user.id).toLowerCase() : "";
  return isAdminId(id) ? id : null;
}
