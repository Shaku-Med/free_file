import { data } from "react-router"
import db from "~/lib/Database/supabase"
import { isValidUUID } from "~/lib/Security/inputValidation"
import { verifyWebhookSecret } from "~/lib/Security/webhookAuth.server"
import { isStillProcessing } from "~/lib/files/uploadStatus"
import type { StoredSound } from "~/lib/music/sound"
import { categoriesFor, confirmedGenres, mergeCategories, parseSoundPayload } from "~/lib/music/sound.server"
import { songGenresFor } from "~/lib/music/songGenres.server"

/**
 * GoUpload → app: what an upload's music sounds like (genre, mood,
 * instruments, voice, tempo), heard by StemsAPI. Stored under
 * files.metadata.sound; a confident genre and its family also become
 * categories. When AcoustID identified the song, its MusicBrainz genres that
 * agree with what was heard come along too. 4xx answers are final, 5xx are
 * retried.
 */

const ok = (body: unknown, status = 200) =>
  data(body, { status, headers: { "Cache-Control": "no-store" } })

const UPLOAD_ID_RE = /^[a-f0-9]{32}$/
const MAX_BODY_BYTES = 16 * 1024

export const loader = async () => new Response(null, { status: 405 })

export const action = async ({ request }: { request: Request }) => {
  if (request.method !== "POST") return ok({ error: "Method not allowed" }, 405)
  if (!verifyWebhookSecret(request)) return ok({ error: "unauthorized" }, 401)
  if (!db) return ok({ error: "unavailable" }, 503)

  const declared = Number(request.headers.get("content-length") ?? "0")
  if (!Number.isFinite(declared) || declared > MAX_BODY_BYTES) return ok({ error: "too large" }, 413)
  let body: { upload_id?: unknown; user_id?: unknown; music?: unknown }
  try {
    const text = await request.text()
    if (text.length > MAX_BODY_BYTES) return ok({ error: "too large" }, 413)
    body = JSON.parse(text)
  } catch {
    return ok({ error: "invalid json" }, 400)
  }

  const uploadId = typeof body.upload_id === "string" ? body.upload_id.trim() : ""
  const userId = typeof body.user_id === "string" ? body.user_id.trim() : ""
  if (!UPLOAD_ID_RE.test(uploadId)) return ok({ error: "invalid upload_id" }, 400)
  if (!isValidUUID(userId)) return ok({ error: "invalid user_id" }, 400)
  const parsed = parseSoundPayload(body.music)
  if (!parsed) return ok({ error: "invalid music" }, 422)

  const { data: row, error: fetchErr } = await db
    .from("files")
    .select("id, owner_id, upload_status, metadata, categories, acoustid_recording_id")
    .eq("unique_id", uploadId)
    .maybeSingle()
  if (fetchErr) {
    console.error("[internal/music-tags] fetch:", fetchErr.message ?? fetchErr)
    return ok({ error: "fetch failed" }, 500)
  }
  if (!row) return ok({ error: "file not found" }, 404)
  if (String(row.owner_id) !== userId) return ok({ error: "ownership mismatch" }, 403)
  const status = typeof row.upload_status === "string" ? row.upload_status.toLowerCase() : ""
  if (status === "failed") return ok({ error: "upload failed" }, 409)
  if (isStillProcessing(status)) return ok({ error: "file not ready" }, 503)

  const metadata =
    row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
      ? (row.metadata as Record<string, unknown>)
      : {}
  const previous = metadata.sound as Partial<StoredSound> | undefined
  const exact = confirmedGenres(await songGenresFor(row.acoustid_recording_id), parsed.families)
  const described = { ...parsed, exact_genres: exact }
  const { categories, added } = mergeCategories(
    row.categories,
    previous?.added_categories,
    categoriesFor(described),
  )
  const sound: StoredSound = {
    ...described,
    analyzed_at: new Date().toISOString(),
    added_categories: added,
  }

  const { error: updErr } = await db
    .from("files")
    .update({ metadata: { ...metadata, sound }, categories })
    .eq("id", row.id)
  if (updErr) {
    console.error("[internal/music-tags] update:", updErr.message ?? updErr)
    return ok({ error: "update failed" }, 500)
  }
  return ok({ ok: true })
}
