import { data } from "react-router";
import type { LoaderFunctionArgs } from "react-router";
import { isAuthenticated } from "~/lib/Security/Password";
import db from "~/lib/Database/supabase";
import { isValidFileId, isValidUUID, sanitizeString } from "~/lib/Security/inputValidation";
import { invalidateFileByUniqueId } from "~/lib/Services/accessCache.server";
import { normalizeCaptionEntries } from "~/lib/captions/vtt";
import { keyMomentsEnabled, setKeyMomentsEnabled } from "~/lib/files/keyMoments";
import { isSameOrigin } from "~/lib/Security/sameOrigin.server";
import { rateLimiter } from "~/routes/Auth/fun/rateLimit.server";
import {
  canOwnerSetVisibility,
  isFileVisibility,
  visibilityOf,
  visibilityRefusal,
  type FileVisibility,
} from "~/lib/Security/visibility";

const toJson = (body: unknown, status = 200) => data(body, { status });

/**
 * A cover the owner may pick: a picture inside this file's own storage folder
 * ({dd_mm_yyyy}/{unique_id}/), which is where its frames and an uploaded
 * custom cover live. Anything else could show someone else's image, private or
 * explicit, as this file's cover.
 */
function isOwnCoverPath(path: string, uniqueId: string): boolean {
  const m = /^(\d{2}_\d{2}_\d{4})\/([A-Za-z0-9_-]{1,128})\/([A-Za-z0-9_-]{1,100}\.(?:jpg|jpeg|png|webp))$/i.exec(path);
  return !!m && m[2] === uniqueId;
}

/** Fields returned to the client for the edit-upload form (no secrets). */
function fileEditResponsePayload(row: Record<string, unknown>) {
  return {
    id: row.id,
    unique_id: row.unique_id,
    file_title: row.file_title ?? null,
    file_description: row.file_description ?? null,
    is_public: row.is_public ?? true,
    visibility: visibilityOf(row),
    // Owner-only endpoint (the query is scoped by owner_id), so it is safe to
    // tell them their file is held and why. moderation_evidence stays server
    // side; the flag alone is what the UI needs to explain a disabled control.
    visibility_locked: row.visibility_locked === true,
    moderation_flag: row.moderation_flag ?? null,
    categories: row.categories ?? [],
    tags: row.tags ?? [],
    comments_enabled: row.comments_enabled !== false,
    comment_limit: row.comment_limit ?? null,
    default_thumbnail: row.default_thumbnail ?? null,
    file_type: row.file_type ?? null,
    is_adult: row.is_adult ?? false,
    metadata: row.metadata ?? null,
    captions: normalizeCaptionEntries(row.captions),
  };
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  if (request.method !== "GET") {
    return toJson({ error: "Method not allowed" }, 405);
  }

  const user = await isAuthenticated(request, ["id"]);
  if (!user?.id) {
    return toJson({ error: "Unauthorized" }, 401);
  }

  if (!db) {
    return toJson({ error: "Database not initialized" }, 500);
  }

  const url = new URL(request.url);
  const fileId = url.searchParams.get("fileId")?.trim();
  if (!fileId || !isValidFileId(fileId)) {
    return toJson({ error: "Invalid fileId" }, 400);
  }

  try {
    let row: Record<string, unknown> | null = null;

    const { data: rpcRows, error: rpcError } = await db.rpc("get_file_for_owner_edit", {
      p_lookup: fileId,
      p_viewer_id: user.id,
    });

    if (!rpcError && Array.isArray(rpcRows) && rpcRows[0]) {
      row = rpcRows[0] as Record<string, unknown>;
    } else {
      if (rpcError) {
        console.warn("[api/files GET] get_file_for_owner_edit (fallback):", rpcError.message);
      }
      const lookupField = isValidUUID(fileId) ? "id" : "unique_id";
      const { data: qrow, error: qErr } = await db
        .from("files")
        .select(
          "id, unique_id, file_title, file_description, is_public, visibility, visibility_locked, moderation_flag, categories, tags, comments_enabled, comment_limit, default_thumbnail, file_type, is_adult, metadata, captions"
        )
        .eq(lookupField, fileId)
        .eq("owner_id", user.id)
        .maybeSingle();

      if (qErr) {
        console.error("[api/files GET] fallback query:", qErr);
        return toJson({ error: "Failed to load file" }, 500);
      }
      if (qrow) row = qrow as unknown as Record<string, unknown>;
    }

    if (!row) {
      return toJson({ error: "Not found" }, 404);
    }

    const file = fileEditResponsePayload(row);
    return toJson({ success: true, file: { ...file, key_moments_enabled: await keyMomentsEnabled(String(file.id)) } }, 200);
  } catch (e) {
    console.error("[api/files GET]", e);
    return toJson({ error: "Internal server error" }, 500);
  }
};

export const action = async ({ request }: { request: Request }) => {
  try {
    if (request.method !== "PATCH") {
      return toJson({ error: "Method not allowed" }, 405);
    }
    if (!isSameOrigin(request)) {
      return toJson({ error: "Forbidden" }, 403);
    }

    const user = await isAuthenticated(request, ["id"]);
    if (!user || !user.id) {
      return toJson({ error: "Unauthorized" }, 401);
    }

    const limit = await rateLimiter.checkLimit(user.id, "file-edit", 30, 60_000, 5 * 60_000);
    if (!limit.allowed) {
      return toJson({ error: "Too many changes. Wait a minute and try again." }, 429);
    }

    if (!db) {
      return toJson({ error: "Database not initialized" }, 500);
    }

    const body = await request.json();
    const { fileId, title, description, isPublic, visibility, categories, tags, defaultThumbnail, commentsEnabled, commentLimit, markers, isMusic, keyMoments } = body || {};

    /**
     * Skip-intro / next-episode markers  owner-edited, baked into `metadata.markers` so
     * every viewer's player picks them up automatically. Each field accepts a non-negative
     * number (seconds) or null to clear it. We sanity-check the relationship between the
     * intro start/end so the player can't get into a state where the skip button never hides.
     */
    let parsedMarkers: { introStart: number | null; introEnd: number | null; creditsStart: number | null } | undefined;
    if (markers !== undefined) {
      if (markers === null) {
        parsedMarkers = { introStart: null, introEnd: null, creditsStart: null };
      } else if (typeof markers !== "object") {
        return toJson({ error: "markers must be an object or null" }, 400);
      } else {
        const m = markers as Record<string, unknown>;
        const coerce = (k: string): number | null | undefined => {
          if (!(k in m)) return undefined;
          const v = m[k];
          if (v === null) return null;
          if (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 86_400) return v;
          return Symbol() as unknown as number; // sentinel for "invalid"
        };
        const isStart = coerce("introStart");
        const isEnd = coerce("introEnd");
        const cStart = coerce("creditsStart");
        if (typeof isStart === "symbol" || typeof isEnd === "symbol" || typeof cStart === "symbol") {
          return toJson({ error: "markers values must be non-negative numbers (seconds) or null" }, 400);
        }
        if (
          typeof isStart === "number" &&
          typeof isEnd === "number" &&
          isEnd <= isStart
        ) {
          return toJson({ error: "markers.introEnd must be greater than markers.introStart" }, 400);
        }
        parsedMarkers = {
          introStart: isStart === undefined ? null : (isStart as number | null),
          introEnd: isEnd === undefined ? null : (isEnd as number | null),
          creditsStart: cStart === undefined ? null : (cStart as number | null),
        };
      }
    }

    if (!fileId || !isValidFileId(fileId)) {
      return toJson({ error: "Invalid fileId" }, 400);
    }

    const sanitizedTitle = title !== undefined ? sanitizeString(String(title), 200) : undefined;
    const sanitizedDescription = description !== undefined ? sanitizeString(String(description), 5000) : undefined;

    if (sanitizedTitle !== undefined && sanitizedTitle.length > 200) {
      return toJson({ error: "Title must be 200 characters or less" }, 400);
    }

    if (sanitizedDescription !== undefined && sanitizedDescription.length > 5000) {
      return toJson({ error: "Description must be 5000 characters or less" }, 400);
    }

    if (isPublic !== undefined && typeof isPublic !== "boolean") {
      return toJson({ error: "isPublic must be boolean" }, 400);
    }

    if (categories !== undefined && !Array.isArray(categories)) {
      return toJson({ error: "categories must be an array" }, 400);
    }

    if (tags !== undefined && !Array.isArray(tags)) {
      return toJson({ error: "tags must be an array" }, 400);
    }

    if (commentsEnabled !== undefined && typeof commentsEnabled !== "boolean") {
      return toJson({ error: "commentsEnabled must be boolean" }, 400);
    }

    if (keyMoments !== undefined && typeof keyMoments !== "boolean") {
      return toJson({ error: "keyMoments must be boolean" }, 400);
    }

    if (defaultThumbnail !== undefined && typeof defaultThumbnail !== "string") {
      return toJson({ error: "defaultThumbnail must be a string" }, 400);
    }

    const lookupField = isValidUUID(fileId) ? "id" : "unique_id";
    const { data: fileRow, error: fetchError } = await db
      .from("files")
      .select("id, unique_id, owner_id, file_type, metadata, visibility, is_public, visibility_locked, moderation_flag, thumbnails")
      .eq(lookupField, fileId)
      .single();

    if (fetchError || !fileRow) {
      return toJson({ error: "File not found" }, 404);
    }

    if (fileRow.owner_id !== user.id) {
      return toJson({ error: "Forbidden" }, 403);
    }

    // Image files use their own endpoint as thumbnail  reject thumbnail changes
    const isImageFile = typeof fileRow.file_type === "string" && fileRow.file_type.startsWith("image/");
    if (isImageFile && typeof defaultThumbnail === "string") {
      return toJson({ error: "Thumbnail cannot be changed for image files" }, 400);
    }

    const updateData: Record<string, any> = {};
    if (sanitizedTitle !== undefined) {
      updateData.file_title = sanitizedTitle.length > 0 ? sanitizedTitle : null;
    }
    if (sanitizedDescription !== undefined) {
      updateData.file_description = sanitizedDescription.length > 0 ? sanitizedDescription : null;
    }
    // Visibility. Written as `visibility`, never as a raw is_public passthrough,
    // and refused outright while moderation holds the file. The database trigger
    // enforces the same rule, so this check is about returning a usable error
    // rather than being the only thing standing in the way.
    if (typeof isPublic === "boolean" || isFileVisibility(visibility)) {
      const requested: FileVisibility = isFileVisibility(visibility)
        ? visibility
        : isPublic
          ? "public"
          : "private";
      const current = visibilityOf(fileRow as Record<string, unknown>);
      if (requested !== current) {
        if (!canOwnerSetVisibility(fileRow as Record<string, unknown>, requested)) {
          return toJson(
            { error: visibilityRefusal(fileRow as Record<string, unknown>), code: "visibility_locked" },
            403,
          );
        }
        updateData.visibility = requested;
      }
    }
    if (Array.isArray(categories)) {
      updateData.categories = [
        ...new Set(
          categories
            .filter((c): c is string => typeof c === "string")
            .map((c) => sanitizeString(c, 50).trim())
            .filter((c) => c.length > 0),
        ),
      ].slice(0, 20);
    }
    if (Array.isArray(tags)) {
      updateData.tags = [
        ...new Set(
          tags
            .filter((t): t is string => typeof t === "string")
            .map((t) => sanitizeString(t, 50).trim())
            .filter((t) => t.length > 0),
        ),
      ].slice(0, 30);
    }
    if (typeof commentsEnabled === "boolean") {
      updateData.comments_enabled = commentsEnabled;
    }
    // Owner override for the auto-detected music flag. Images can't be music, so
    // the toggle is ignored for them.
    if (typeof isMusic === "boolean" && !fileRow.file_type?.startsWith("image/")) {
      updateData.is_music = isMusic;
    }
    if (commentLimit !== undefined) {
      // null = unlimited, 0 = disabled, positive integer = limit
      if (commentLimit === null) {
        updateData.comment_limit = null;
      } else if (
        typeof commentLimit === "number" &&
        Number.isInteger(commentLimit) &&
        commentLimit >= 0 &&
        commentLimit <= 1_000_000
      ) {
        updateData.comment_limit = commentLimit;
      } else {
        return toJson({ error: "commentLimit must be null or an integer from 0 to 1000000" }, 400);
      }
    }
    if (typeof defaultThumbnail === "string") {
      // Paths the upload worker already stored for this file are fine as is,
      // which keeps older files with other naming schemes editable.
      const thumbs: unknown[] = Array.isArray(fileRow.thumbnails) ? fileRow.thumbnails : [];
      const stored = thumbs.filter((t): t is string => typeof t === "string");
      if (
        defaultThumbnail.length > 0 &&
        !stored.includes(defaultThumbnail) &&
        !isOwnCoverPath(defaultThumbnail, String(fileRow.unique_id ?? ""))
      ) {
        return toJson({ error: "That cover isn't one of this video's images." }, 400);
      }
      updateData.default_thumbnail = defaultThumbnail.length > 0 ? defaultThumbnail : null;
    }

    /** Merge markers into the existing metadata jsonb so we don't clobber other keys. */
    if (parsedMarkers !== undefined) {
      const existingMeta =
        fileRow.metadata && typeof fileRow.metadata === "object" && !Array.isArray(fileRow.metadata)
          ? (fileRow.metadata as Record<string, unknown>)
          : {};
      const allNull =
        parsedMarkers.introStart === null &&
        parsedMarkers.introEnd === null &&
        parsedMarkers.creditsStart === null;
      const nextMeta: Record<string, unknown> = { ...existingMeta };
      if (allNull) {
        delete nextMeta.markers;
      } else {
        nextMeta.markers = parsedMarkers;
      }
      updateData.metadata = nextMeta;
    }

    if (typeof keyMoments === "boolean" && !(await setKeyMomentsEnabled(fileRow.id, keyMoments))) {
      return toJson({ error: "Could not change key moments. Try again." }, 503);
    }

    if (Object.keys(updateData).length === 0) {
      if (typeof keyMoments === "boolean") return toJson({ success: true }, 200);
      return toJson({ error: "No changes provided" }, 400);
    }

    const { data: updatedFile, error: updateError } = await db
      .from("files")
      .update(updateData)
      .eq(lookupField, fileId)
      .eq("owner_id", user.id)
      .select("id, file_title, file_description, is_public, visibility, categories, tags, comments_enabled, comment_limit, default_thumbnail, preview_endpoint, metadata, is_music")
      .single();

    if (updateError) {
      // The trigger's own refusal: moderation locked the file a moment ago, or
      // the app is live before adult_visibility_choice.sql has been run.
      if (updateError.code === "23514") {
        return toJson(
          { error: visibilityRefusal(fileRow as Record<string, unknown>), code: "visibility_locked" },
          403,
        );
      }
      console.error("Failed to update file:", updateError);
      return toJson({ error: "Failed to update file" }, 500);
    }

    // Visibility / NSFW / metadata may have changed  drop the cached row so the next
    // segment / image / manifest fetch revalidates against Supabase.
    invalidateFileByUniqueId(
      typeof fileRow.unique_id === "string" ? fileRow.unique_id : null,
    );

    return toJson({ success: true, file: updatedFile }, 200);
  } catch (error) {
    console.error("Error updating file:", error);
    return toJson({ error: "Internal server error" }, 500);
  }
};
