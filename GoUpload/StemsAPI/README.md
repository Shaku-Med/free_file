# StemsAPI

Stem separation sidecar for the player's audio visualizer. It splits a track
into drums, bass, other and vocals with Demucs (htdemucs, CPU only) and answers
with energy curves for the kick, snare, hihat, bass and other bands of those
stems. GoUpload turns the curves into `audio_stems.json` and replaces the
instant full mix analysis written during the upload.

It also listens to the track and describes it in words, the way a music
generator prompt reads: "R&B and hip hop, rapped and sung vocals, around 95
BPM." GoUpload hands that to the app, which shows it on the watch page and
uses the genres for categories and each listener's taste.

It runs after an upload is published, one track at a time, at the lowest CPU
priority, so it never holds up an upload. Only videos the music detector hears
music in are sent, up to 20 minutes long. The description goes first since it
takes seconds and separation takes minutes.

## How it listens

- AST (`MIT/ast-finetuned-audioset-10-10-0.4593`, BSD 3) tags five 10 second
  windows from the middle of the track with AudioSet's 527 labels. It decides
  whether this is music at all, the genre families (hip hop, R&B and soul,
  African, Latin, electronic and 13 more), rap or singing, male or female
  voice, instruments and mood. Talking, chewing and ringtones come back as not
  music and get no tags.
- CLAP (`laion/larger_clap_general`) only names a subgenre (amapiano, drill,
  afro house, about 150 in `music_labels.py`) inside a family AST already
  heard, and only when it is clearly sure. Otherwise the family stands.
- Tempo comes from onset autocorrelation in numpy (`tempo.py`).
- When AcoustID identifies the song, the app adds its MusicBrainz genres, but
  only the ones that fit a family heard here. Voters gave "Ballin'" the genre
  electronic; AST hears R&B and hip hop, so it shows hip hop, trap and
  contemporary R&B.

Audio alone is reliable for family, voice and tempo. Instruments and moods are
named only when they stand out, and subgenres are a best effort.

## Trust model

- Internal network shared with goupload only: no internet, no Redis, no other
  sidecar. Never published.
- Every request carries `X-Internal-Secret` (`STEMS_API_SECRET`, 32+
  characters). The service refuses to start without it. On the VPS
  `goupload-compose.sh` makes `stems.env` once, root 0600, like `redis.env`.
- The secret is checked before any of the body is read. The body is raw FLAC,
  capped at `STEMS_MAX_UPLOAD_BYTES`, and ffmpeg is told it's FLAC, so a file
  posing as a playlist can't make it open other files or URLs.
- Every model file is pinned by sha256 at build time and the weights are
  checked again before loading. Transformers runs offline
  (`HF_HUB_OFFLINE`, `TRANSFORMERS_OFFLINE`), so nothing is fetched at runtime.
- The answer is band curves or a short description, never audio.

## API

`POST /separate`: body is the FLAC file, `Content-Type: audio/flac`, header
`X-Internal-Secret`. Returns:

```json
{ "fps": 43.066406, "duration": 242.3, "frames": 10433,
  "series": { "kick": [], "snare": [], "hihat": [], "bass": [], "other": [] } }
```

401 bad secret, 413 too large, 415 not FLAC, 422 could not decode, 503 with
`Retry-After` when one track is running and `STEMS_MAX_QUEUE` more are waiting.

`POST /describe`: same body, header and errors. Returns:

```json
{ "version": 2, "is_music": true, "music": 0.81,
  "families": [{ "name": "r&b and soul", "score": 0.32 }, { "name": "hip hop", "score": 0.17 }],
  "genres": [], "moods": [], "instruments": [],
  "vocals": "rap and singing", "bpm": 95, "seconds": 180.4,
  "tags": "r&b, hip hop, rap and singing, 95 bpm",
  "description": "R&B and hip hop, rapped and sung vocals, around 95 BPM." }
```

or `{ "version": 2, "is_music": false, "music": 0.01, "seconds": 61 }`.
GoUpload checks every label against `^[a-z0-9&' -]{1,40}$` before passing it on.

`GET /health`: liveness and the current inflight count.

## Settings

| Variable | Default | |
| --- | --- | --- |
| `STEMS_THREADS` | 2 | Torch threads. 4 was no faster than 2 in testing. |
| `STEMS_MAX_SECONDS` | 1200 | Audio past this is ignored. |
| `STEMS_MAX_QUEUE` | 2 | Requests that may wait behind the running one. |
| `STEMS_MAX_UPLOAD_BYTES` | 256 MB | Body cap. |

`CLAP_MODEL_DIR`, `CLAP_MODEL_SHA256`, `AST_MODEL_DIR` and `AST_MODEL_SHA256`
are set in the Dockerfile; the service refuses to start without them.

Separation runs about 1.3x real time on two cores and 1.6 GB of memory at
peak. The two listening models add about 0.85 GB once loaded, and a
description takes 10 to 15 seconds and peaks near 1.45 GB, so the whole
container should stay near 2.5 GB, under the 3 GB compose limit. Jobs never
overlap.

## Backfill

Music published before this service existed only has the instant analysis.
`goupload -backfill-stems` rebuilds each one's audio from its published HLS
audio rendition and queues an ordinary stems job, at most two waiting at a
time so new uploads never queue behind it. It records progress in
`upload/stems-backfill.jsonl` and appends to `upload/stems-backfill.log`, and
a rerun skips what is done, so a deploy restarting the container loses nothing.

```
docker exec goupload /app/goupload -backfill-stems -dry-run
docker exec -d goupload /app/goupload -backfill-stems
docker exec goupload tail -n 20 /app/upload/stems-backfill.log
```

Only one run goes at a time: a second start writes "not starting" to the log
and exits. While this service is down the backfill waits instead of queueing,
since a job queued then would use up its attempts.

`-limit N` stops after N uploads, `-retry-failed` tries earlier failures again,
and `-before` moves the cutoff (default: when this service went live).

`-describe-only` queues jobs that only describe, for music published before the
listener existed. It defaults the cutoff to now and keeps its own progress in
`upload/describe-backfill.jsonl` and `upload/describe-backfill.log`.

```
docker exec -d goupload /app/goupload -backfill-stems -describe-only
docker exec goupload tail -n 20 /app/upload/describe-backfill.log
```

## Tests

```
pip install --index-url https://download.pytorch.org/whl/cpu torch==2.15.0
pip install -r requirements.txt pytest
pip install --no-deps -r requirements-ml.txt
pip install cloudpickle==3.1.2 retrying==1.4.2 submitit==1.5.4
pip install -r requirements-clap.txt
python -m pytest tests
```
