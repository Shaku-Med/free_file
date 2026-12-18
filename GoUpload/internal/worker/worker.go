package worker

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"time"

	"goupload/internal/upload"
	"goupload/lib/acoustid"
	"goupload/lib/assembler"
	"goupload/lib/colors"
	"goupload/lib/embed"
	"goupload/lib/env"
	"goupload/lib/ffmpeg"
	"goupload/lib/fingerprintdb"
	ghlib "goupload/lib/github"
	"goupload/lib/langdetect"
	"goupload/lib/logger"
	"goupload/lib/musicdetect"
	"goupload/lib/nsfw"
	"goupload/lib/queue"
	"goupload/lib/r2"
	"goupload/lib/security"
	"goupload/lib/stems"
	"goupload/lib/transcribe"
	"goupload/lib/webhook"
)

// workerUserIDPattern mirrors the HTTP ingress check (middleware.userIDPattern).
// Jobs are read back from Redis; if an attacker can write to the queue, these
// fields would otherwise flow straight into filesystem paths. We re-validate
// before any disk operation as defense-in-depth.
var workerUserIDPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)

type Config struct {
	ChunksDir    string
	OutputDir    string
	TempDir      string
	HLSDir       string
	ThumbnailDir string
	// AcoustIDDir holds per-upload MP3 clips for the AcoustID sidecar:
	// upload/acoustid/{userID}/{uploadID}/clip.mp3
	AcoustIDDir   string
	NSFWApiURL    string
	NSFWApiSecret string // X-Webhook-Secret for app /api/nsfw/detect; often UPLOAD_WEBHOOK_SECRET
	// R2 holds every new upload. Files stored on GitHub before the move keep
	// loading from their github_repo; nothing new is written there.
	R2 *r2.Client
	// Embed: optional local embedding sidecar client for semantic search.
	Embed *embed.Client
	// Music: optional local MusicDetector sidecar; the source of truth for
	// is_music when set. Falls back to the stems heuristic when nil/unreachable.
	Music *musicdetect.Client
	// AcoustID: optional song-ID sidecar. Soft-fail; never blocks the upload.
	AcoustID *acoustid.Client
	// Fingerprints: on-VPS SQLite fingerprint store + matcher. When set, audio
	// duplicate detection runs locally and only the resulting link is sent to
	// the app (raw hashes never leave the box). Nil = fingerprinting disabled.
	Fingerprints *fingerprintdb.DB
	// Transcriber makes auto captions; nil turns them off. CaptionsDir holds
	// each queued upload's audio: upload/captions/{userID}/{uploadID}/
	Transcriber *transcribe.Config
	CaptionsDir string
	// Stems separates music uploads for the visualizer; nil or disabled keeps
	// the instant full mix analysis. StemsDir holds each queued upload's
	// audio: upload/stems/{userID}/{uploadID}/
	Stems    *stems.Client
	StemsDir string
}

type Worker struct {
	queue  *queue.Client
	log    *logger.Logger
	nsfw   *nsfw.Detector
	cfg    Config
	stopCh chan struct{}
	wg     sync.WaitGroup
}

func New(q *queue.Client, log *logger.Logger, cfg Config) *Worker {
	if cfg.TempDir == "" {
		cfg.TempDir = "upload/temp_processing"
	}
	if cfg.HLSDir == "" {
		cfg.HLSDir = "upload/hls"
	}
	if cfg.ThumbnailDir == "" {
		cfg.ThumbnailDir = "upload/thumbnails"
	}
	if cfg.AcoustIDDir == "" {
		cfg.AcoustIDDir = "upload/acoustid"
	}

	return &Worker{
		queue:  q,
		log:    log,
		nsfw:   nsfw.NewDetector(cfg.NSFWApiURL, cfg.NSFWApiSecret),
		cfg:    cfg,
		stopCh: make(chan struct{}),
	}
}

func contentTypeFor(name string) string {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".m3u8":
		return "application/vnd.apple.mpegurl"
	case ".ts":
		return "video/mp2t"
	case ".m4s", ".mp4", ".m4v":
		return "video/mp4"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".png":
		return "image/png"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".bmp":
		return "image/bmp"
	case ".json":
		return "application/json"
	default:
		return "application/octet-stream"
	}
}

func (w *Worker) putLocalR2(ctx context.Context, key, localPath string) error {
	if w.cfg.R2 == nil {
		return fmt.Errorf("r2 client not configured")
	}
	data, err := os.ReadFile(localPath)
	if err != nil {
		return err
	}
	return w.cfg.R2.PutObject(ctx, key, data, contentTypeFor(key))
}

// uploadBatchR2 pushes a set of (RepoPath -> LocalPath) files to R2 using the
// same key layout GitHub used, with bounded concurrency. Returns the first
// error; the caller cleans up and fails the job on error.
func (w *Worker) uploadBatchR2(ctx context.Context, files []ghlib.BatchFile) error {
	if w.cfg.R2 == nil {
		return fmt.Errorf("r2 client not configured")
	}
	const concurrency = 6
	sem := make(chan struct{}, concurrency)
	var wg sync.WaitGroup
	var mu sync.Mutex
	var firstErr error
	for _, f := range files {
		wg.Add(1)
		go func(file ghlib.BatchFile) {
			defer wg.Done()
			// Catch any panic so a single file's blow-up cant take the worker
			// (and the whole process) down.
			defer func() {
				if r := recover(); r != nil {
					if w.log != nil {
						w.log.Errorf("uploadBatchR2 panic recovered file=%s err=%v", file.RepoPath, r)
					}
					mu.Lock()
					if firstErr == nil {
						firstErr = fmt.Errorf("upload panic: %v", r)
					}
					mu.Unlock()
				}
			}()
			sem <- struct{}{}
			defer func() { <-sem }()
			mu.Lock()
			stop := firstErr != nil
			mu.Unlock()
			if stop {
				return
			}
			data, err := os.ReadFile(file.LocalPath)
			if err == nil {
				err = w.cfg.R2.PutObject(ctx, file.RepoPath, data, contentTypeFor(file.RepoPath))
			}
			if err != nil {
				mu.Lock()
				if firstErr == nil {
					firstErr = err
				}
				mu.Unlock()
			}
		}(f)
	}
	wg.Wait()
	return firstErr
}

func (w *Worker) Start() {
	w.wg.Add(1)
	go w.run()
}

func (w *Worker) Stop() {
	close(w.stopCh)
	w.wg.Wait()
}

// recoverOrphanedJobs picks up every job that was mid-flight when the process
// last stopped (a deploy, a reboot, an OOM kill). Those jobs were already popped
// off the queue, so nothing else would ever finish them and the file row would
// sit at its last progress percentage forever. A job whose input is still on
// disk goes back to the front of the queue and carries on; one that is gone,
// stopped by its owner, or interrupted maxJobAttempts times is cleaned up
// instead, on disk and in storage, and the app is told.
//
// Startup only, before any worker takes a job. A live worker's current job is
// in this same set, so sweeping at any other time would fail work that is
// running perfectly well.
func (w *Worker) recoverOrphanedJobs() {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	jobs, err := w.queue.OrphanedJobs(ctx)
	if err != nil {
		w.log.Errorf("orphan job sweep failed: %v", err)
		return
	}
	resumed := 0
	for _, job := range jobs {
		_ = w.queue.ClearInFlight(context.Background(), job.ID)
		// Identifiers reach the filesystem below; a record that fails the same
		// checks processJob makes is failed without touching any path.
		if !workerUserIDPattern.MatchString(job.UserID) || !upload.ValidUploadID(job.UploadID) {
			w.failJob(job, "interrupted with a malformed record")
			continue
		}
		if _, ferr := security.SafeUploadFilename(job.FileName); ferr != nil {
			w.failJob(job, "interrupted with a malformed record")
			continue
		}
		switch {
		case w.canceled(job):
			w.abortCanceled(job, "", w.jobLocalPaths(job)...)
			w.purgeStored(job)
		case job.Attempts >= maxJobAttempts:
			w.giveUp(job, fmt.Sprintf("it was interrupted %d times", job.Attempts))
		case !assembler.Resumable(w.assemblerConfig(job)):
			w.giveUp(job, "its input is gone")
		default:
			if rerr := w.queue.Requeue(context.Background(), job); rerr != nil {
				w.giveUp(job, "it could not be queued again: "+rerr.Error())
				continue
			}
			resumed++
			w.log.Infof("resuming interrupted job=%s upload=%s live=%v after %d attempt(s)", job.ID, job.UploadID, job.Live, job.Attempts)
		}
	}
	if len(jobs) > 0 {
		w.log.Infof("orphan job sweep found %d interrupted job(s), resumed %d", len(jobs), resumed)
	}
}

// maxJobAttempts caps how often an interrupted job is picked up again, so one
// that keeps taking the worker down with it does not do so forever.
const maxJobAttempts = 3

var dateFolderPattern = regexp.MustCompile(`^\d{2}_\d{2}_\d{4}$`)

// storageFolder is the job's dated storage directory, fixed the first time it
// is needed and kept on the in-flight record, so a run picked up again after a
// restart (even on another day) writes over what the first one uploaded
// instead of leaving it orphaned in a second folder.
func (w *Worker) storageFolder(job *queue.Job) string {
	if !dateFolderPattern.MatchString(job.DateFolder) {
		job.DateFolder = ghlib.DateFolder(time.Now())
		_ = w.queue.MarkInFlight(context.Background(), job)
	}
	return job.DateFolder
}

func (w *Worker) assemblerConfig(job *queue.Job) assembler.Config {
	return assembler.Config{
		ChunksDir:   w.cfg.ChunksDir,
		OutputDir:   w.cfg.OutputDir,
		UserID:      job.UserID,
		UploadID:    job.UploadID,
		FileName:    job.FileName,
		TotalChunks: job.TotalChunks,
	}
}

// jobLocalPaths is every working file and folder a job can leave on disk, for
// removeLocal (which never takes a per-user folder that still holds others).
func (w *Worker) jobLocalPaths(job *queue.Job) []string {
	out := assembler.OutputPath(w.assemblerConfig(job))
	hlsDir := filepath.Join(w.cfg.HLSDir, job.UserID, job.UploadID)
	thumbDir := filepath.Join(w.cfg.ThumbnailDir, job.UserID, job.UploadID)
	chunkDir := filepath.Join(w.cfg.ChunksDir, job.UserID, job.UploadID)
	return []string{
		out, filepath.Dir(out),
		hlsDir, filepath.Dir(hlsDir),
		thumbDir, filepath.Dir(thumbDir),
		chunkDir, filepath.Dir(chunkDir),
	}
}

// purgeStored deletes what a job uploaded. A record from before the storage
// folder was kept on it only has its creation time, so the folders either side
// of that day are tried too; every one of them ends in the upload's own id.
func (w *Worker) purgeStored(job *queue.Job) {
	if w.cfg.R2 == nil {
		return
	}
	folders := []string{job.DateFolder}
	if !dateFolderPattern.MatchString(job.DateFolder) {
		folders = nil
		for _, d := range []int{-1, 0, 1} {
			folders = append(folders, ghlib.DateFolder(job.CreatedAt.AddDate(0, 0, d)))
		}
	}
	for _, folder := range folders {
		prefix := folder + "/" + job.UploadID + "/"
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		n, err := w.cfg.R2.DeletePrefix(ctx, prefix, 20000, 8)
		cancel()
		if err != nil {
			w.log.Errorf("purge stored upload job=%s prefix=%s deleted=%d err=%s", job.ID, prefix, n, err.Error())
		} else if n > 0 {
			w.log.Infof("purged stored upload job=%s prefix=%s deleted=%d", job.ID, prefix, n)
		}
	}
}

// giveUp fails an interrupted job that can't run again, leaving nothing behind
// on disk. One that had already gone live keeps what it stored: the app keeps
// that video with the qualities it got. Anything else is deleted from storage
// too, and the app removes its row and refunds the upload. A record written
// before jobs kept their storage folder never said whether it went live, so
// its storage is left alone rather than risk breaking a video people can watch.
func (w *Worker) giveUp(job *queue.Job, reason string) {
	if !job.Live && dateFolderPattern.MatchString(job.DateFolder) {
		w.purgeStored(job)
	}
	w.failJob(job, "interrupted and not resumed: "+reason, w.jobLocalPaths(job)...)
}

// sweepLocalLeftovers deletes working files that no running or waiting job
// owns: what a job left behind when it died before cleaning up after itself.
// Anything touched within maxAge is left alone as well.
func (w *Worker) sweepLocalLeftovers(maxAge time.Duration) int {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	running, err := w.queue.OrphanedJobs(ctx)
	if err != nil {
		return 0
	}
	waiting, err := w.queue.QueuedUploadIDs(ctx)
	if err != nil {
		return 0
	}
	owned := make(map[string]bool, len(running)+len(waiting))
	for _, j := range running {
		owned[j.UploadID] = true
	}
	for _, id := range waiting {
		owned[id] = true
	}

	cutoff := time.Now().Add(-maxAge)
	removed := 0
	// assembled/<user>/<upload>_<name>, hls/<user>/<upload>, thumbnails/<user>/<upload>
	for _, root := range []string{w.cfg.OutputDir, w.cfg.HLSDir, w.cfg.ThumbnailDir} {
		users, _ := os.ReadDir(root)
		for _, u := range users {
			if !u.IsDir() {
				continue
			}
			userDir := filepath.Join(root, u.Name())
			entries, _ := os.ReadDir(userDir)
			for _, e := range entries {
				id, _, _ := strings.Cut(e.Name(), "_")
				if !upload.ValidUploadID(id) || owned[id] {
					continue
				}
				info, ierr := e.Info()
				if ierr != nil || info.ModTime().After(cutoff) {
					continue
				}
				if os.RemoveAll(filepath.Join(userDir, e.Name())) == nil {
					removed++
				}
			}
			// Only goes once it is empty: it holds the user's other uploads too.
			_ = os.Remove(userDir)
		}
	}
	return removed
}

// keepUndelivered holds a terminal update the app could not take, for
// retryUndelivered to send again once it is back.
func (w *Worker) keepUndelivered(u webhook.Undelivered) {
	raw, err := json.Marshal(u)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := w.queue.PushOutbox(ctx, raw); err != nil {
		w.log.Errorf("keep undelivered update job=%s upload=%s status=%s err=%s  files row may be stuck", u.Payload.JobID, u.Payload.UploadID, u.Payload.Status, err.Error())
	}
}

// outboxMaxAge is how long a kept update is retried before it is dropped.
const outboxMaxAge = 24 * time.Hour

// retryUndelivered sends every kept update again, oldest first. While the app
// is still down the first one fails and the rest wait for the next round.
func (w *Worker) retryUndelivered() {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	n, err := w.queue.OutboxLen(ctx)
	if err != nil {
		return
	}
	for i := int64(0); i < n; i++ {
		raw, err := w.queue.PopOutbox(ctx)
		if err != nil || raw == nil {
			return
		}
		var u webhook.Undelivered
		if json.Unmarshal(raw, &u) != nil {
			continue
		}
		if time.Since(u.Since) > outboxMaxAge {
			w.log.Errorf("dropping undelivered update job=%s upload=%s status=%s after %s  files row may be stuck", u.Payload.JobID, u.Payload.UploadID, u.Payload.Status, outboxMaxAge)
			continue
		}
		if webhook.Redeliver(u) {
			w.log.Infof("delivered kept update job=%s upload=%s status=%s", u.Payload.JobID, u.Payload.UploadID, u.Payload.Status)
			continue
		}
		_ = w.queue.PushOutbox(ctx, raw)
		return
	}
}

func (w *Worker) run() {
	defer w.wg.Done()
	w.log.Infof("worker started")
	w.recoverOrphanedJobs()
	var lastOrphanCleanup time.Time

	for {
		select {
		case <-w.stopCh:
			w.log.Infof("worker stopping")
			return
		default:
		}

		if lastOrphanCleanup.IsZero() || time.Since(lastOrphanCleanup) > 30*time.Minute {
			if n, err := upload.CleanupOrphanedChunks(w.cfg.ChunksDir, 24*time.Hour); err == nil && n > 0 {
				w.log.Infof("orphan chunk cleanup removed %d dirs", n)
			}
			lastOrphanCleanup = time.Now()
		}

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		job, err := w.queue.Dequeue(ctx, 3*time.Second)
		cancel()

		if err != nil {
			w.log.Errorf("dequeue error: %s", err.Error())
			time.Sleep(time.Second)
			continue
		}

		if job == nil {
			continue
		}

		w.processJob(job)
	}
}

// decodeThumbnailBase64 decodes a client-provided thumbnail from the upload complete JSON.
// Browsers often omit base64 padding; data URLs or stray whitespace break StdEncoding.DecodeString.
func decodeThumbnailBase64(s string) ([]byte, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil, fmt.Errorf("empty thumbnail payload")
	}
	// Strip data:image/...;base64, prefix if present
	if idx := strings.Index(s, ","); idx >= 0 {
		prefix := strings.ToLower(s[:idx])
		if strings.Contains(prefix, "base64") {
			s = strings.TrimSpace(s[idx+1:])
		}
	}
	s = strings.ReplaceAll(s, "\n", "")
	s = strings.ReplaceAll(s, "\r", "")
	s = strings.ReplaceAll(s, " ", "")
	s = strings.TrimSpace(s)
	if s == "" {
		return nil, fmt.Errorf("empty base64 after normalize")
	}
	// Pad to multiple of 4 (required by Go's decoder; some JS stacks omit '=')
	switch len(s) % 4 {
	case 1:
		return nil, fmt.Errorf("illegal base64 length")
	case 2:
		s += "=="
	case 3:
		s += "="
	}
	return base64.StdEncoding.DecodeString(s)
}

func (w *Worker) notifyRunningProgress(job *queue.Job, pct int) {
	if pct < 0 {
		pct = 0
	}
	if pct > 100 {
		pct = 100
	}
	webhook.NotifyJobStatus(webhook.Payload{
		JobID:    job.ID,
		Status:   "running",
		UploadID: job.UploadID,
		UserID:   job.UserID,
		FileName: job.FileName,
		FileSize: job.FileSize,
		Progress: &pct,
	})
}

// notifyQualitiesReady tells the app a live video has every quality it is going
// to get. size is what now lives in R2 for it; 0 leaves the recorded size alone.
func (w *Worker) notifyQualitiesReady(job *queue.Job, size int64) {
	// Whatever was kept while the app was down goes first, so it never hears
	// "every quality is in" before "it is live".
	w.retryUndelivered()
	webhook.NotifyJobStatus(webhook.Payload{
		JobID:    job.ID,
		Status:   "qualities_ready",
		UploadID: job.UploadID,
		UserID:   job.UserID,
		FileName: job.FileName,
		FileSize: size,
	})
}

// embedForFile builds the document text (title + description + AI caption +
// categories + tags) and asks the local sidecar for a semantic-search vector.
// Soft-fail: nil on any error  search just stays lexical for this file.
func (w *Worker) embedForFile(job *queue.Job, categories, tags []string, metadata map[string]interface{}) []float32 {
	if w.cfg.Embed == nil || !w.cfg.Embed.Enabled() {
		return nil
	}
	var parts []string
	if t := strings.TrimSpace(job.Title); t != "" {
		parts = append(parts, t)
	}
	if d := strings.TrimSpace(job.Description); d != "" {
		parts = append(parts, d)
	}
	if metadata != nil {
		if v, ok := metadata["description"].(string); ok && strings.TrimSpace(v) != "" {
			parts = append(parts, strings.TrimSpace(v))
		}
	}
	if len(categories) > 0 {
		parts = append(parts, strings.Join(categories, " "))
	}
	if len(tags) > 0 {
		parts = append(parts, strings.Join(tags, " "))
	}
	if len(parts) == 0 {
		parts = append(parts, strings.TrimSpace(job.FileName))
	}
	text := strings.TrimSpace(strings.Join(parts, ". "))
	if text == "" {
		return nil
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	vecs, err := w.cfg.Embed.Embed(ctx, []string{text}, "passage")
	if err != nil {
		w.log.Errorf("embed failed job=%s err=%s (continuing without vector)", job.ID, err.Error())
		return nil
	}
	if len(vecs) != 1 {
		return nil
	}
	return vecs[0]
}

// musicScoreThreshold: tag "Music" at/above this stems music score.
func musicScoreThreshold() float64 {
	if raw := os.Getenv("MUSIC_SCORE_THRESHOLD"); raw != "" {
		if v, err := strconv.ParseFloat(raw, 64); err == nil && v > 0 && v <= 1 {
			return v
		}
	}
	return 0.6
}

// musicProbeSeconds: how much audio to send the MusicDetector sidecar. Matches
// its own analysis cap so we don't ship more than it looks at.
func musicProbeSeconds() int {
	if raw := os.Getenv("MUSIC_PROBE_SECONDS"); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil && v > 0 {
			return v
		}
	}
	return 180
}

// heuristicIsMusic is the pre-sidecar signal, used as the fallback: a high stems
// beat-score, or any category that already mentions music (user/vision tags).
func heuristicIsMusic(stems *ffmpeg.AudioStemsResult, categories []string) bool {
	if stems != nil && stems.HasAudio && stems.MusicScore >= musicScoreThreshold() {
		return true
	}
	for _, c := range categories {
		if strings.Contains(strings.ToLower(c), "music") {
			return true
		}
	}
	return false
}

// classifyMusic asks the MusicDetector sidecar whether a file is actually music
// (by the music fraction of its audio). Soft-fail: ok=false on any problem so the
// caller falls back to the stems heuristic. A compact mono clip is sent, not the
// whole video. When ok, res carries segment ranges for AcoustID clip cutting.
func (w *Worker) classifyMusic(job *queue.Job, videoPath string) (res *musicdetect.Result, ok bool) {
	if w.cfg.Music == nil || !w.cfg.Music.Enabled() {
		return nil, false
	}
	// Probe clip goes to an ephemeral temp dir, NOT thumbDir (which is uploaded to
	// storage) or the upload volume. The whole dir is removed when we're done, so
	// nothing lingers on disk even if a step below fails.
	probeDir, err := os.MkdirTemp("", "musicprobe-")
	if err != nil {
		w.log.Infof("music probe tempdir failed job=%s reason=%s", job.ID, err.Error())
		return nil, false
	}
	defer os.RemoveAll(probeDir)

	clip, err := ffmpeg.ExtractAudioClip(videoPath, probeDir, musicProbeSeconds())
	if err != nil {
		w.log.Infof("music probe extract failed job=%s reason=%s", job.ID, err.Error())
		return nil, false
	}

	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Second)
	defer cancel()
	res, err = w.cfg.Music.Classify(ctx, clip)
	if err != nil || res == nil {
		w.log.Infof("music detector unavailable job=%s reason=%v (using heuristic)", job.ID, err)
		return nil, false
	}
	return res, true
}

func acoustidMinSegmentSec() float64 {
	v := 15.0
	if raw := strings.TrimSpace(os.Getenv("ACOUSTID_MIN_SEGMENT_SEC")); raw != "" {
		if n, err := strconv.ParseFloat(raw, 64); err == nil && n >= 0 {
			v = n
		}
	}
	return v
}

func acoustidMaxClipSec() float64 {
	v := 120.0
	if raw := strings.TrimSpace(os.Getenv("ACOUSTID_MAX_CLIP_SEC")); raw != "" {
		if n, err := strconv.ParseFloat(raw, 64); err == nil && n > 0 {
			v = n
		}
	}
	return v
}

// acoustidClipDir is upload/acoustid/{userID}/{uploadID}/ — same shape as
// thumbnails/hls so the clip is easy to find by file id.
func (w *Worker) acoustidClipDir(job *queue.Job) string {
	return filepath.Join(w.cfg.AcoustIDDir, job.UserID, job.UploadID)
}

// enqueueAcoustID cuts a short MP3 into upload/acoustid/{user}/{uploadID}/clip.mp3
// then POSTs that file to the AcoustID sidecar (202 + Redis queue). Soft-fail.
// When MusicDetector didn't return segments, falls back to the first N seconds.
// sourceDuration is the whole-track length (seconds) AcoustID needs for lookup.
// storagePrefix is the thumbnail/storage folder (e.g. "10_08_2026/{uploadID}/").
func (w *Worker) enqueueAcoustID(job *queue.Job, videoPath string, musicRes *musicdetect.Result, sourceDuration float64, storagePrefix string) {
	if w.cfg.AcoustID == nil || !w.cfg.AcoustID.Enabled() {
		return
	}
	maxClip := acoustidMaxClipSec()
	start, end := 0.0, maxClip
	if musicRes != nil {
		if s, e, ok := musicRes.BestMusicWindow(acoustidMinSegmentSec(), maxClip); ok {
			start, end = s, e
		} else {
			w.log.Infof("acoustid job=%s: no music segment, using first %.0fs", job.ID, maxClip)
		}
	} else {
		w.log.Infof("acoustid job=%s: no detector segments, using first %.0fs", job.ID, maxClip)
	}

	clipDir := w.acoustidClipDir(job)
	clip, err := ffmpeg.ExtractAudioRange(videoPath, clipDir, start, end-start)
	if err != nil {
		w.log.Infof("acoustid extract failed job=%s reason=%s", job.ID, err.Error())
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	titleHint := strings.TrimSpace(job.Title)
	if titleHint == "" {
		titleHint = strings.TrimSpace(job.FileName)
	}
	err = w.cfg.AcoustID.IdentifyAsync(ctx, clip, acoustid.IdentifyJob{
		JobID:          job.ID,
		UploadID:       job.UploadID,
		UniqueID:       job.UploadID,
		UserID:         job.UserID,
		StoragePrefix:  storagePrefix,
		ClipStart:      start,
		ClipEnd:        end,
		SourceDuration: sourceDuration,
		TitleHint:      titleHint,
	})
	// Clip was handed off (or failed) — remove local copy immediately.
	w.cleanupAcoustIDClip(job)
	if err != nil {
		w.log.Infof("acoustid enqueue failed job=%s reason=%s", job.ID, err.Error())
		return
	}
	w.log.Infof("acoustid queued job=%s upload=%s window=%.1f-%.1f source_dur=%.1f prefix=%s", job.ID, job.UploadID, start, end, sourceDuration, storagePrefix)
}

func (w *Worker) cancelAcoustID(jobID string) {
	if w.cfg.AcoustID == nil || !w.cfg.AcoustID.Enabled() || jobID == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := w.cfg.AcoustID.Cancel(ctx, jobID); err != nil {
		w.log.Infof("acoustid cancel failed job=%s reason=%s", jobID, err.Error())
	}
}

func (w *Worker) cleanupAcoustIDClip(job *queue.Job) {
	if job == nil || job.UploadID == "" || job.UserID == "" {
		return
	}
	dir := w.acoustidClipDir(job)
	_ = os.RemoveAll(dir)
	// Best-effort: prune empty parent user dir.
	_ = os.Remove(filepath.Join(w.cfg.AcoustIDDir, job.UserID))
}

// visionFrameSamples is how many full-resolution frames are SafeSearch'd
// individually for the adult gate. Each is one Google Vision call, so this
// trades cost against coverage. Per-frame scoring avoids the mosaic dilution
// that weakens a grid-only check.
func visionFrameSamples() int {
	n := 6
	if raw := strings.TrimSpace(os.Getenv("VISION_FRAME_SAMPLES")); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil && v > 0 {
			n = v
		}
	}
	if n > 30 {
		n = 30
	}
	return n
}

// sampleFrameData picks up to n frames evenly spread across the video
// (first and last included), returning their raw bytes for per-frame scoring.
func sampleFrameData(thumbs []ffmpeg.Thumbnail, n int) [][]byte {
	count := len(thumbs)
	if count == 0 || n <= 0 {
		return nil
	}
	if n == 1 {
		return [][]byte{thumbs[count/2].Data}
	}
	if n >= count {
		out := make([][]byte, 0, count)
		for i := range thumbs {
			out = append(out, thumbs[i].Data)
		}
		return out
	}
	out := make([][]byte, 0, n)
	seen := make(map[int]struct{}, n)
	for i := 0; i < n; i++ {
		idx := i * (count - 1) / (n - 1)
		if _, dup := seen[idx]; dup {
			continue
		}
		seen[idx] = struct{}{}
		out = append(out, thumbs[idx].Data)
	}
	return out
}

func appendCategoryIfMissing(categories []string, category string) []string {
	for _, c := range categories {
		if strings.EqualFold(strings.TrimSpace(c), category) {
			return categories
		}
	}
	return append(categories, category)
}

// splitFingerprints flattens fingerprints into the parallel arrays the
// webhook payload carries (smaller JSON than an array of objects).
func splitFingerprints(fps []ffmpeg.AudioFingerprint) ([]uint32, []int32) {
	if len(fps) == 0 {
		return nil, nil
	}
	hashes := make([]uint32, len(fps))
	offsets := make([]int32, len(fps))
	for i, fp := range fps {
		hashes[i] = fp.Hash
		offsets[i] = fp.Offset
	}
	return hashes, offsets
}

// sharedRootDirs are directories that hold *every* job's working files
// failJob must NEVER RemoveAll one of these, or it'll wipe out siblings
// that are still mid-pipeline. We accept some empty leftover dirs in
// exchange for never trashing a healthy job.
var sharedRootDirs = map[string]struct{}{
	"assembled":       {},
	"hls":             {},
	"thumbnails":      {},
	"acoustid":        {},
	"temp":            {},
	"temp_processing": {},
	"upload":          {},
}

func (w *Worker) failJob(job *queue.Job, reason string, cleanupPaths ...string) {
	w.log.Errorf("job FAILED job=%s reason=%s", job.ID, reason)
	// Drop any queued / in-flight AcoustID work for this upload job.
	w.cancelAcoustID(job.ID)
	w.cleanupAcoustIDClip(job)
	w.removeLocal(cleanupPaths...)
	_ = w.queue.SetJobStatus(context.Background(), job.ID, "failed")
	webhook.NotifyJobStatus(webhook.Payload{JobID: job.ID, Status: "failed", UploadID: job.UploadID, UserID: job.UserID, FileName: job.FileName, FileSize: job.FileSize})
}

// rejectGraphicViolence is the reason sent when the gore check refuses a file.
const rejectGraphicViolence = "graphic_violence"

// rejectJob refuses an upload that breaks the rules. Everything it stored is
// deleted and the app is told why, so the owner hears it was removed rather
// than that processing broke.
func (w *Worker) rejectJob(job *queue.Job, reason string) {
	w.log.Infof("job REJECTED job=%s reason=%s", job.ID, reason)
	w.cancelAcoustID(job.ID)
	w.cleanupAcoustIDClip(job)
	w.removeLocal(w.jobLocalPaths(job)...)
	w.purgeStored(job)
	_ = w.queue.SetJobStatus(context.Background(), job.ID, "failed")
	webhook.NotifyJobStatus(webhook.Payload{JobID: job.ID, Status: "failed", UploadID: job.UploadID, UserID: job.UserID, FileName: job.FileName, FileSize: job.FileSize, RejectReason: reason})
}

// canceled reports whether the owner stopped this upload from the studio.
func (w *Worker) canceled(job *queue.Job) bool {
	return w.queue.IsCanceled(context.Background(), job.UploadID)
}

// abortCanceled tears down an upload its owner stopped. The app has already
// removed it, so no webhook goes out; what is left is this job's local files
// and anything already uploaded under storagePrefix (empty when nothing was).
func (w *Worker) abortCanceled(job *queue.Job, storagePrefix string, cleanupPaths ...string) {
	w.log.Infof("job canceled by owner job=%s upload=%s", job.ID, job.UploadID)
	w.cancelAcoustID(job.ID)
	w.cleanupAcoustIDClip(job)
	w.removeLocal(cleanupPaths...)
	if storagePrefix != "" && w.cfg.R2 != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		n, err := w.cfg.R2.DeletePrefix(ctx, storagePrefix, 20000, 8)
		cancel()
		if err != nil {
			w.log.Errorf("canceled upload purge failed job=%s prefix=%s deleted=%d err=%s", job.ID, storagePrefix, n, err.Error())
		} else {
			w.log.Infof("canceled upload purged job=%s prefix=%s deleted=%d", job.ID, storagePrefix, n)
		}
	}
	_ = w.queue.SetJobStatus(context.Background(), job.ID, "canceled")
}

// removeLocal deletes a job's working files and directories, never a shared root.
func (w *Worker) removeLocal(cleanupPaths ...string) {
	for _, p := range cleanupPaths {
		if p == "" {
			continue
		}
		// Non-recursive first: works for empty parent dirs and is harmless
		// when the dir holds other jobs (errors out, no damage).
		if err := os.Remove(p); err == nil {
			continue
		}
		info, statErr := os.Stat(p)
		if statErr != nil {
			continue
		}
		if !info.IsDir() {
			_ = os.Remove(p)
			continue
		}
		// Refuse to recurse into any shared-root directory  that's the
		// regression that nuked sibling jobs' assembled files. A per-user folder
		// directly inside one (assembled/<user>) is shared too: it holds the same
		// user's other uploads, so it only ever goes once it is empty (above).
		if _, shared := sharedRootDirs[filepath.Base(p)]; shared {
			continue
		}
		if _, shared := sharedRootDirs[filepath.Base(filepath.Dir(p))]; shared {
			continue
		}
		_ = os.RemoveAll(p)
	}
}

func (w *Worker) processJob(job *queue.Job) {
	start := time.Now()

	// The job is already popped off Redis by the time we get here, so there is
	// nothing left to retry it. A panic below used to escape run() and kill the
	// whole process: the file row kept whatever progress percentage it last
	// received and sat there forever. Turn any panic into an ordinary failure so
	// the row always reaches a terminal state.
	// A job picked up again after a restart may already be live: the app was told
	// then, so it is not told twice, and it still needs to hear when the rest lands.
	completed := job.Live
	// Live on its lowest quality with higher ones still encoding. However the job
	// ends from here, the app must hear that the video is done changing.
	qualitiesPending := job.Live
	defer func() {
		if r := recover(); r != nil {
			w.log.Errorf("job PANIC job=%s user=%s upload=%s err=%v\n%s", job.ID, job.UserID, job.UploadID, r, debug.Stack())
			// Already told the app it succeeded: failing it now would undo a
			// good upload over a panic in the trailing log line.
			if !completed {
				w.failJob(job, fmt.Sprintf("panic: %v", r))
			}
		}
		if qualitiesPending {
			w.notifyQualitiesReady(job, 0)
			_ = w.queue.SetJobStatus(context.Background(), job.ID, "completed")
		}
		// Cleared last. While this key exists the next startup treats the job as
		// orphaned and fails it, which is what we want if the process dies
		// before reaching a terminal state.
		_ = w.queue.ClearInFlight(context.Background(), job.ID)
	}()
	// Counted on the in-flight record, so a job that keeps taking the worker
	// down with it stops being picked up again after a few tries.
	job.Attempts++
	_ = w.queue.MarkInFlight(context.Background(), job)

	_ = w.queue.SetJobStatus(context.Background(), job.ID, "running")
	w.notifyRunningProgress(job, 10)
	w.log.Infof("processing job=%s user=%s upload=%s file=%s", job.ID, job.UserID, job.UploadID, job.FileName)

	// Re-validate identifiers before they reach the filesystem. The HTTP ingress
	// already checks these, but jobs are read from Redis  if the queue is ever
	// writable by an attacker, an unvalidated FileName/UserID/UploadID with
	// "../" could let assembler.Assemble write outside the upload root.
	if !workerUserIDPattern.MatchString(job.UserID) || !upload.ValidUploadID(job.UploadID) {
		w.log.Errorf("rejecting job=%s: malformed user/upload id", job.ID)
		_ = w.queue.SetJobStatus(context.Background(), job.ID, "failed")
		webhook.NotifyJobStatus(webhook.Payload{JobID: job.ID, Status: "failed", UploadID: job.UploadID, UserID: job.UserID, FileName: job.FileName, FileSize: job.FileSize})
		return
	}
	if _, err := security.SafeUploadFilename(job.FileName); err != nil {
		w.log.Errorf("rejecting job=%s: invalid filename: %v", job.ID, err)
		_ = w.queue.SetJobStatus(context.Background(), job.ID, "failed")
		webhook.NotifyJobStatus(webhook.Payload{JobID: job.ID, Status: "failed", UploadID: job.UploadID, UserID: job.UserID, FileName: job.FileName, FileSize: job.FileSize})
		return
	}

	// Stopped while it waited in the queue: nothing was uploaded, only its chunks exist.
	if w.canceled(job) {
		_ = assembler.Cleanup(w.cfg.ChunksDir, job.UserID, job.UploadID)
		// Non-recursive: the user's folder may hold their other uploads' chunks.
		_ = os.Remove(filepath.Join(w.cfg.ChunksDir, job.UserID))
		w.abortCanceled(job, "")
		return
	}

	if w.cfg.R2 == nil {
		w.failJob(job, "r2 storage not configured")
		return
	}
	const storageBackend = "r2"
	storageBucket := w.cfg.R2.Bucket()

	// Picked up again after a restart, a job may already have its file built
	// and its chunks gone; it carries on from that file.
	result, reused := assembler.Previous(w.assemblerConfig(job))
	var err error
	if reused {
		w.log.Infof("resuming job=%s from its assembled file (attempt %d)", job.ID, job.Attempts)
	} else {
		result, err = assembler.Assemble(w.assemblerConfig(job))
	}
	if err != nil {
		w.log.Errorf("assembly failed job=%s err=%s", job.ID, err.Error())
		_ = assembler.Cleanup(w.cfg.ChunksDir, job.UserID, job.UploadID)
		_ = os.Remove(filepath.Join(w.cfg.ChunksDir, job.UserID))
		_ = w.queue.SetJobStatus(context.Background(), job.ID, "failed")
		webhook.NotifyJobStatus(webhook.Payload{JobID: job.ID, Status: "failed", UploadID: job.UploadID, UserID: job.UserID, FileName: job.FileName, FileSize: job.FileSize})
		return
	}
	w.log.Infof("assembled job=%s output=%s size=%d", job.ID, result.OutputPath, result.FileSize)
	w.notifyRunningProgress(job, 20)

	if result.FileSize == 0 {
		assembledDir := filepath.Dir(result.OutputPath)
		_ = assembler.Cleanup(w.cfg.ChunksDir, job.UserID, job.UploadID)
		w.failJob(job, "assembled file is empty (0 bytes)", result.OutputPath, assembledDir, filepath.Dir(assembledDir))
		return
	}

	if err := assembler.Cleanup(w.cfg.ChunksDir, job.UserID, job.UploadID); err != nil {
		w.log.Errorf("chunk cleanup failed job=%s err=%s", job.ID, err.Error())
	} else {
		_ = os.Remove(filepath.Join(w.cfg.ChunksDir, job.UserID))
	}

	if !isVideo(job.FileName) && !isImage(job.FileName) {
		assembledDir := filepath.Dir(result.OutputPath)
		w.failJob(job, "unsupported file type: "+job.FileName, result.OutputPath, assembledDir, filepath.Dir(assembledDir))
		return
	}

	if !isVideo(job.FileName) {
		w.log.Infof("image file, validating job=%s", job.ID)

		if !hasMediaHeader(result.OutputPath, "image") {
			assembledDir := filepath.Dir(result.OutputPath)
			w.failJob(job, "file is not a valid image (corrupt or wrong format)", result.OutputPath, assembledDir, filepath.Dir(assembledDir))
			return
		}
		w.log.Infof("image validated job=%s", job.ID)
		w.notifyRunningProgress(job, 40)

		dateFolder := w.storageFolder(job)
		// Never put the user-supplied filename in the storage key  it can
		// contain spaces / unicode / unsafe chars that break the path. Use a
		// fixed name; the original filename stays in the files.filename column.
		ghPath := dateFolder + "/" + job.UploadID + "/" + safeImageObjectName(job.FileName)
		if upErr := w.putLocalR2(context.Background(), ghPath, result.OutputPath); upErr != nil {
			w.log.Errorf("storage upload failed backend=%s job=%s path=%s err=%s", storageBackend, job.ID, ghPath, upErr.Error())
			_ = w.queue.SetJobStatus(context.Background(), job.ID, "failed")
			webhook.NotifyJobStatus(webhook.Payload{JobID: job.ID, Status: "failed", UploadID: job.UploadID, UserID: job.UserID, FileName: job.FileName, FileSize: job.FileSize})
			return
		}
		w.log.Infof("storage uploaded backend=%s job=%s path=%s", storageBackend, job.ID, ghPath)
		w.notifyRunningProgress(job, 65)

		isAdult := false
		contentFlag := "" // "adult" | "harmful"; drives the visibility lock
		var imgColors []string
		var categories, tags []string
		var metadata map[string]interface{}

		if isImage(job.FileName) && result.FileSize > 0 && result.FileSize <= 25*1024*1024 {
			data, rerr := os.ReadFile(result.OutputPath)
			if rerr != nil {
				assembledDir := filepath.Dir(result.OutputPath)
				w.failJob(job, "failed to read file for vision check: "+rerr.Error(), result.OutputPath, assembledDir, filepath.Dir(assembledDir))
				return
			}

			visionRes, derr := w.nsfw.Detect(data)
			if derr != nil {
				assembledDir := filepath.Dir(result.OutputPath)
				w.failJob(job, "vision detection failed: "+derr.Error(), result.OutputPath, assembledDir, filepath.Dir(assembledDir))
				return
			}
			w.nsfw.CheckGore(&visionRes)
			w.nsfw.CheckExplicit(&visionRes)
			w.log.Infof("vision check job=%s adult=%v flag=%q reason=%q gore=%q second_opinion=%q labels=%d", job.ID, visionRes.IsNSFW, visionRes.Category, visionRes.FlagReason, visionRes.GoreCheck, visionRes.SecondOpinion, len(visionRes.Labels))
			if visionRes.GoreConfirmed() {
				w.rejectJob(job, rejectGraphicViolence)
				return
			}
			isAdult = visionRes.IsNSFW
			contentFlag = visionRes.Category
			categories, tags, metadata = buildVisionData(&visionRes, job.Title, job.Description, job.UserCategories, job.UserTags)

			extracted, cerr := colors.ExtractDominant(data, 6)
			if cerr != nil {
				w.log.Errorf("color extraction failed job=%s err=%s (continuing)", job.ID, cerr.Error())
			} else {
				imgColors = extracted
				w.log.Infof("colors extracted job=%s count=%d", job.ID, len(imgColors))
			}
		}

		if err := os.Remove(result.OutputPath); err != nil {
			w.log.Errorf("cleanup assembled file failed job=%s err=%s", job.ID, err.Error())
		} else {
			w.log.Infof("cleanup assembled file job=%s path=%s", job.ID, result.OutputPath)
		}
		// Non-recursive removes: if the user has other concurrent uploads
		// in flight, these will fail silently and the orphan sweeper will
		// pick up the dir later. Using RemoveAll here used to wipe sibling
		// jobs' assembled files (concurrent worker pool regression).
		assembledDir := filepath.Dir(result.OutputPath)
		_ = os.Remove(assembledDir)
		_ = os.Remove(filepath.Dir(assembledDir))

		// Stopped while it was being checked: the picture is already stored.
		if w.canceled(job) {
			w.abortCanceled(job, dateFolder+"/"+job.UploadID+"/")
			return
		}
		w.notifyRunningProgress(job, 92)
		_ = w.queue.SetJobStatus(context.Background(), job.ID, "completed")
		webhook.NotifyJobStatus(webhook.Payload{
			JobID:    job.ID,
			Status:   "completed",
			UploadID: job.UploadID,
			UserID:   job.UserID,
			FileName: job.FileName,
			// Actual stored bytes (assembled file). For images this matches
			// the source closely; we still send the post-processing number so
			// the ledger reflects R2 reality, not the declared size.
			FileSize:            result.FileSize,
			Endpoint:            ghPath,
			IsAdult:             &isAdult,
			ContentFlag:         contentFlag,
			Colors:              imgColors,
			Categories:          categories,
			Tags:                tags,
			Metadata:            metadata,
			FileSeriesID:        job.FileSeriesID,
			FileSeriesEpisodeID: job.FileSeriesEpisodeID,
			IsNewSeries:         job.IsNewSeries,
			NewEpisodeName:      job.NewEpisodeName,
			ParentEpisodeID:     job.ParentEpisodeID,
			StorageBackend:      storageBackend,
			StorageBucket:       storageBucket,
			Embedding:           w.embedForFile(job, categories, tags, metadata),
			// Detected from the uploader's own words only - the AI caption is
			// always English and would mislabel non-English uploads.
			ContentLanguage: langdetect.Detect(job.Title, job.Description),
		})
		w.log.Infof("job complete job=%s duration=%s", job.ID, time.Since(start))
		return
	}

	// The upload checked this when the first chunk arrived; checked again here
	// since everything below hands the file to ffmpeg.
	if !hasMediaHeader(result.OutputPath, "video") {
		assembledDir := filepath.Dir(result.OutputPath)
		w.failJob(job, "file is not a valid video (corrupt or wrong format)", result.OutputPath, assembledDir, filepath.Dir(assembledDir))
		return
	}

	// Checked before any heavy work. A job that went live before a restart keeps
	// going, and a duration ffprobe cannot read fails in ExtractThumbnails below.
	if limit := maxVideoSeconds(); !job.Live {
		if secs, derr := ffmpeg.GetDuration(result.OutputPath); derr == nil && secs > limit {
			assembledDir := filepath.Dir(result.OutputPath)
			w.failJob(job, fmt.Sprintf("video runs %.0fs, over the %.0fs limit", secs, limit), result.OutputPath, assembledDir, filepath.Dir(assembledDir))
			return
		}
	}

	thumbDir := filepath.Join(w.cfg.ThumbnailDir, job.UserID, job.UploadID)
	thumbResult, err := ffmpeg.ExtractThumbnails(result.OutputPath, thumbDir)
	if err != nil {
		assembledDir := filepath.Dir(result.OutputPath)
		w.failJob(job, "thumbnail extraction failed (broken video): "+err.Error(), result.OutputPath, assembledDir, filepath.Dir(assembledDir), thumbDir, filepath.Dir(thumbDir))
		return
	}
	w.log.Infof("extracted %d thumbnails job=%s duration=%.2fs", len(thumbResult.Thumbnails), job.ID, thumbResult.Duration)
	w.notifyRunningProgress(job, 35)

	previewPath, metaPath, perr := ffmpeg.BuildThumbnailPreview(thumbDir, thumbResult)
	if perr != nil {
		w.log.Errorf("thumbnail preview failed job=%s err=%s", job.ID, perr.Error())
	} else {
		w.log.Infof("thumbnail_preview job=%s preview=%s meta=%s", job.ID, previewPath, metaPath)
	}

	// Best effort: a missing hover preview must not fail the upload.
	hoverPreviewOK := false
	if hoverPath, herr := ffmpeg.BuildHoverPreview(result.OutputPath, thumbDir, thumbResult.Duration); herr != nil {
		w.log.Errorf("hover preview failed job=%s err=%s", job.ID, herr.Error())
	} else {
		hoverPreviewOK = true
		w.log.Infof("hover_preview job=%s path=%s", job.ID, hoverPath)
		// Uploaded with the rest of thumbDir. Without it the preview still works
		// anywhere H.264 does.
		if webmPath, werr := ffmpeg.BuildHoverPreviewWebM(hoverPath); werr != nil {
			w.log.Errorf("hover preview webm failed job=%s err=%s", job.ID, werr.Error())
		} else {
			w.log.Infof("hover_preview_webm job=%s path=%s", job.ID, webmPath)
		}
	}

	// One full-quality grid replaces the per-frame thumb_*.jpg files. On
	// success the individual frames are dropped so they are neither uploaded
	// nor listed; cells map back to timestamps via thumbnail_grid.json.
	gridOK := false
	if gridPath, gridMetaPath, gerr := ffmpeg.BuildThumbnailGrid(thumbDir, thumbResult); gerr != nil {
		w.log.Errorf("thumbnail grid failed job=%s err=%s", job.ID, gerr.Error())
	} else {
		gridOK = true
		ffmpeg.CleanupThumbnails(thumbResult.Thumbnails)
		w.log.Infof("thumbnail_grid job=%s grid=%s meta=%s", job.ID, gridPath, gridMetaPath)
	}

	// ExtractWaveform always writes a file now  peaks if extraction
	// succeeded, zeros otherwise (silent/no-audio videos). werr is purely
	// informational; the file ships either way.
	waveformResult, werr := ffmpeg.ExtractWaveform(result.OutputPath, thumbDir)
	hasAudio := false
	if waveformResult != nil {
		hasAudio = waveformResult.HasAudio
	}
	if werr != nil {
		w.log.Infof("waveform fallback (flat) job=%s reason=%s has_audio=%v", job.ID, werr.Error(), hasAudio)
	} else if waveformResult != nil {
		w.log.Infof("waveform job=%s path=%s has_audio=%v", job.ID, waveformResult.Path, hasAudio)
	}

	// Audio stems (visualizer) + fingerprints (duplicate detection) off ONE
	// PCM decode. Soft-fail like the waveform: the stems file lands in
	// thumbDir so the early thumbnail batch ships it; fingerprints ride the
	// completion webhook.
	stemsResult, audioFingerprints, serr := ffmpeg.ExtractAudioStemsAndFingerprints(result.OutputPath, thumbDir)
	if serr != nil {
		w.log.Infof("audio stems skipped job=%s reason=%s", job.ID, serr.Error())
	} else if stemsResult != nil {
		w.log.Infof("audio stems job=%s events=%d has_audio=%v fingerprints=%d",
			job.ID, stemsResult.EventCount, stemsResult.HasAudio, len(audioFingerprints))
	}
	fpHashes, fpOffsets := splitFingerprints(audioFingerprints)

	if verr := ffmpeg.ValidateVideo(result.OutputPath); verr != nil {
		assembledDir := filepath.Dir(result.OutputPath)
		w.failJob(job, "broken video file: "+verr.Error(), result.OutputPath, assembledDir, filepath.Dir(assembledDir), thumbDir, filepath.Dir(thumbDir))
		return
	}
	w.log.Infof("video validated job=%s", job.ID)

	videoInfo, probeErr := ffmpeg.ProbeVideo(result.OutputPath)
	if probeErr != nil {
		assembledDir := filepath.Dir(result.OutputPath)
		w.failJob(job, "cannot read video metadata: "+probeErr.Error(), result.OutputPath, assembledDir, filepath.Dir(assembledDir), thumbDir, filepath.Dir(thumbDir))
		return
	}
	w.log.Infof("probe job=%s %dx%d aspect=%s codec=%s fps=%.2f audio=%s/%dHz/%dch",
		job.ID, videoInfo.Width, videoInfo.Height, videoInfo.AspectRatio,
		videoInfo.Codec, videoInfo.Fps, videoInfo.AudioCodec,
		videoInfo.AudioSampleRate, videoInfo.AudioChannels)

	w.notifyRunningProgress(job, 42)

	// ── Early upload: push thumbnails + waveform to storage right away ──
	dateFolder := w.storageFolder(job)
	ghPrefix := dateFolder + "/" + job.UploadID + "/"
	// Local leftovers to clear if the owner stops this upload from here on.
	jobLocal := func() []string {
		assembledDir := filepath.Dir(result.OutputPath)
		hlsDir := filepath.Join(w.cfg.HLSDir, job.UserID, job.UploadID)
		return []string{result.OutputPath, assembledDir, filepath.Dir(assembledDir), hlsDir, filepath.Dir(hlsDir), thumbDir, filepath.Dir(thumbDir)}
	}
	if w.canceled(job) {
		w.abortCanceled(job, ghPrefix, jobLocal()...)
		return
	}
	var thumbnailPaths []string
	// Whether the sidecar artifacts actually reached storage. Gates every path
	// we advertise, so a row never points at files that are not there.
	thumbUploadOK := false
	var videoDuration float64
	defaultThumbPath := ""

	if thumbResult != nil {
		videoDuration = thumbResult.Duration

		// Decode user-chosen default thumbnail before early upload so it's included
		if job.DefaultThumbnail != "" {
			thumbData, derr := decodeThumbnailBase64(job.DefaultThumbnail)
			if derr == nil && len(thumbData) > 0 {
				// The cover is whatever the browser sent, so it is checked like
				// any other image before it can stand for this video.
				thumbData, derr = w.checkedCover(thumbData)
			}
			if derr != nil {
				w.log.Errorf("default thumbnail not used job=%s err=%s", job.ID, derr.Error())
			} else if len(thumbData) == 0 {
				w.log.Errorf("default thumbnail decoded to empty job=%s", job.ID)
			} else {
				dtPath := filepath.Join(thumbDir, "default_thumbnail.jpg")
				if werr := os.WriteFile(dtPath, thumbData, 0644); werr != nil {
					w.log.Errorf("failed to write default thumbnail job=%s err=%s", job.ID, werr.Error())
				} else {
					w.log.Infof("default thumbnail saved job=%s path=%s bytes=%d", job.ID, dtPath, len(thumbData))
					defaultThumbPath = "default_thumbnail.jpg"
				}
			}

		}

		// Auto-pick the middle frame when there is no usable cover. This sits
		// OUTSIDE the block above on purpose: it used to be nested inside
		// `if job.DefaultThumbnail != ""`, so a video uploaded WITHOUT a chosen
		// cover fell through and got no default_thumbnail.jpg at all.
		if defaultThumbPath == "" && len(thumbResult.Thumbnails) > 0 {
			mid := thumbResult.Thumbnails[len(thumbResult.Thumbnails)/2].Data
			if len(mid) > 0 {
				dtPath := filepath.Join(thumbDir, "default_thumbnail.jpg")
				if werr := os.WriteFile(dtPath, mid, 0644); werr != nil {
					w.log.Errorf("auto default thumbnail write failed job=%s err=%s", job.ID, werr.Error())
				} else {
					defaultThumbPath = "default_thumbnail.jpg"
					w.log.Infof("auto default thumbnail (middle frame) job=%s bytes=%d", job.ID, len(mid))
				}
			}
		}

		thumbFiles, cerr := ghlib.CollectDirFlat(thumbDir, ghPrefix)
		if cerr != nil {
			w.log.Errorf("collect thumbnail files (early) failed job=%s err=%s dir=%s", job.ID, cerr.Error(), thumbDir)
		} else if len(thumbFiles) == 0 {
			// Used to fall through logging NOTHING, which looked identical to a
			// successful upload from the outside: HLS shipped, every sidecar
			// artifact silently absent. List what is actually there.
			names := []string{}
			if ents, rerr := os.ReadDir(thumbDir); rerr == nil {
				for _, e := range ents {
					names = append(names, e.Name())
				}
			} else {
				names = append(names, "readdir: "+rerr.Error())
			}
			w.log.Errorf("thumbnail dir yielded NO uploadable files job=%s dir=%s contains=%v", job.ID, thumbDir, names)
		} else {
			var thErr error
			for attempt := 1; attempt <= 3; attempt++ {
				if thErr = w.uploadBatchR2(context.Background(), thumbFiles); thErr == nil {
					thumbUploadOK = true
					w.log.Infof("thumbnails uploaded early backend=%s job=%s files=%d attempt=%d",
						storageBackend, job.ID, len(thumbFiles), attempt)
					break
				}
				w.log.Errorf("thumbnail upload failed backend=%s job=%s attempt=%d/3 err=%s",
					storageBackend, job.ID, attempt, thErr.Error())
				if attempt < 3 {
					time.Sleep(time.Duration(attempt*3) * time.Second)
				}
			}
			if !thumbUploadOK {
				w.log.Errorf("thumbnails NOT in storage job=%s upload=%s; row will omit them rather than point at missing files",
					job.ID, job.UploadID)
			}
		}

		if thumbUploadOK && defaultThumbPath != "" {
			thumbnailPaths = append(thumbnailPaths, ghPrefix+defaultThumbPath)
		}
		if thumbUploadOK && gridOK {
			thumbnailPaths = append(thumbnailPaths, ghPrefix+"thumbnail_grid.jpg")
			thumbnailPaths = append(thumbnailPaths, ghPrefix+"thumbnail_grid.json")
		} else if thumbUploadOK {
			// Grid build failed: fall back to listing the individual frames.
			for i := range thumbResult.Thumbnails {
				thumbnailPaths = append(thumbnailPaths, ghPrefix+filepath.Base(thumbResult.Thumbnails[i].Path))
			}
		}
		if thumbUploadOK {
			thumbnailPaths = append(thumbnailPaths, ghPrefix+"thumbnail_preview.jpg")
			thumbnailPaths = append(thumbnailPaths, ghPrefix+"thumbnail_preview.json")
		}

		defaultThumbGH := ""
		previewGH := ""
		if thumbUploadOK && hoverPreviewOK {
			previewGH = ghPrefix + ffmpeg.HoverPreviewName
		}
		if thumbUploadOK && defaultThumbPath != "" {
			defaultThumbGH = ghPrefix + defaultThumbPath
		}
		pct := 40
		webhook.NotifyJobStatus(webhook.Payload{
			JobID:            job.ID,
			Status:           "running",
			UploadID:         job.UploadID,
			UserID:           job.UserID,
			FileName:         job.FileName,
			FileSize:         job.FileSize,
			Progress:         &pct,
			Thumbnails:       thumbnailPaths,
			DefaultThumbnail: defaultThumbGH,
			PreviewEndpoint:  previewGH,
			Duration:         videoDuration,
			IsReel:           resolveReel(job.ReelMode, videoDuration, videoInfo.Width, videoInfo.Height),
		})
		w.log.Infof("thumbnails available early job=%s paths=%d", job.ID, len(thumbnailPaths))
	}

	isAdult := false
	contentFlag := "" // "adult" | "harmful"; drives the visibility lock
	var vidColors []string
	var categories, tags []string
	var metadata map[string]interface{}

	var loudnessInfo *ffmpeg.LoudnessInfo
	loudnessInfo, err = ffmpeg.ProbeLoudness(result.OutputPath)
	if err != nil {
		w.log.Errorf("loudness analysis failed job=%s err=%s (continuing)", job.ID, err.Error())
	} else {
		w.log.Infof("loudness job=%s integrated=%.1f LUFS peak=%.1f dBTP range=%.1f LU",
			job.ID, loudnessInfo.IntegratedLoudness, loudnessInfo.TruePeak, loudnessInfo.LoudnessRange)
	}

	if thumbResult != nil && len(thumbResult.Thumbnails) > 0 {
		count := len(thumbResult.Thumbnails)
		// Adult gate: SafeSearch several full-resolution frames individually,
		// evenly spread across the video. Per-frame scoring is undiluted (unlike
		// a grid), so this is what actually catches an isolated explicit frame.
		subset := sampleFrameData(thumbResult.Thumbnails, visionFrameSamples())
		// A frame grid holds EVERY sampled frame in one image, so the vision pass
		// covers the whole video, not just the 3 full-size frames above. Prefer
		// the full-quality thumbnail_grid (sharper cells = better adult
		// detection); fall back to the lighter preview sprite when the grid is
		// missing or over the vision API size cap.
		var gridData []byte
		gridCandidates := make([]string, 0, 2)
		if gridOK {
			gridCandidates = append(gridCandidates, filepath.Join(thumbDir, "thumbnail_grid.jpg"))
		}
		if previewPath != "" {
			gridCandidates = append(gridCandidates, previewPath)
		}
		for _, p := range gridCandidates {
			data, gerr := os.ReadFile(p)
			if gerr != nil {
				w.log.Errorf("read vision grid %s failed job=%s err=%s", filepath.Base(p), job.ID, gerr.Error())
				continue
			}
			if len(data) > 0 && len(data) <= maxVisionGridBytes {
				gridData = data
				break
			}
		}
		w.log.Infof("vision sampling %d of %d thumbnails (grid=%v) job=%s", len(subset), count, len(gridData) > 0, job.ID)

		var visionResult *nsfw.Result
		isAdult, visionResult, err = w.nsfw.DetectBatchWithGrid(gridData, subset)
		if err != nil {
			assembledDir := filepath.Dir(result.OutputPath)
			w.failJob(job, "vision detection failed: "+err.Error(), result.OutputPath, assembledDir, filepath.Dir(assembledDir), thumbDir, filepath.Dir(thumbDir))
			return
		}
		w.nsfw.CheckGore(visionResult)
		w.nsfw.CheckExplicit(visionResult)
		goreCheck, secondOpinion := "", ""
		if visionResult != nil {
			contentFlag = visionResult.Category
			goreCheck = visionResult.GoreCheck
			secondOpinion = visionResult.SecondOpinion
			if secondOpinion == "cleared" {
				isAdult = false
			}
		}
		w.log.Infof("vision check job=%s adult=%v flag=%q gore=%q second_opinion=%q (checked %d frames + grid=%v)", job.ID, isAdult, contentFlag, goreCheck, secondOpinion, len(subset), len(gridData) > 0)
		if visionResult.GoreConfirmed() {
			w.rejectJob(job, rejectGraphicViolence)
			return
		}
		if visionResult != nil {
			categories, tags, metadata = buildVisionData(visionResult, job.Title, job.Description, job.UserCategories, job.UserTags)
		}

		var colorSample [][]byte
		colorStep := 1
		if len(thumbResult.Thumbnails) > 5 {
			colorStep = len(thumbResult.Thumbnails) / 5
		}
		for i := 0; i < len(thumbResult.Thumbnails) && len(colorSample) < 5; i += colorStep {
			colorSample = append(colorSample, thumbResult.Thumbnails[i].Data)
		}
		vidColors = colors.ExtractFromMultiple(colorSample, 6)
		w.log.Infof("colors extracted job=%s count=%d", job.ID, len(vidColors))
	}
	w.notifyRunningProgress(job, 55)

	if metadata == nil {
		metadata = make(map[string]interface{})
	}

	// musicScore (stems beat-regularity) is recorded as metadata regardless; it's
	// the fallback signal when the MusicDetector sidecar is off or unreachable.
	if stemsResult != nil && stemsResult.HasAudio {
		metadata["musicScore"] = stemsResult.MusicScore
	}

	// is_music: the MusicDetector sidecar is the source of truth when configured
	// and the file has audio. It gates on the music FRACTION of the track, so
	// clips with only background music under speech are not flagged. Falls back to
	// the stems beat-score + category heuristic when the sidecar is off or
	// unreachable; files with no audio are never music.
	isMusic := false
	var musicRes *musicdetect.Result
	if stemsResult != nil && stemsResult.HasAudio {
		if res, ok := w.classifyMusic(job, result.OutputPath); ok {
			musicRes = res
			isMusic = res.IsMusic
			metadata["musicRatio"] = res.MusicRatio
			w.log.Infof("music detector job=%s is_music=%v ratio=%.2f", job.ID, res.IsMusic, res.MusicRatio)
		} else {
			isMusic = heuristicIsMusic(stemsResult, categories)
		}
	}

	if isMusic {
		categories = appendCategoryIfMissing(categories, "Music")
		// Non-blocking: cut a short MP3 from the detected music window and hand
		// it to the AcoustID sidecar (own Redis queue, concurrency 1).
		w.enqueueAcoustID(job, result.OutputPath, musicRes, videoDuration, ghPrefix)
	} else {
		// Audio fingerprinting (original-sound detection) is music-only, so
		// non-music files send no prints  keeps the index music-only and cuts
		// false matches on talking-head videos.
		fpHashes, fpOffsets = nil, nil
	}

	// Reel status is needed both for the fingerprint matcher (reels can link
	// to an original but never become one) and the payload below. videoInfo
	// can be nil for audio-only music, so read dimensions defensively.
	var vidW, vidH int
	if videoInfo != nil {
		vidW, vidH = videoInfo.Width, videoInfo.Height
	}
	isReel := resolveReel(job.ReelMode, videoDuration, vidW, vidH)
	isReelBool := isReel != nil && *isReel

	// Match fingerprints locally (SQLite on the VPS). The raw hashes never
	// leave the box; only the resulting original link goes to the app.
	var fpProcessed bool
	var originalUniqueID string
	if w.cfg.Fingerprints != nil && len(fpHashes) > 0 && len(fpHashes) == len(fpOffsets) {
		fpProcessed = true
		res, ferr := w.cfg.Fingerprints.Register(
			context.Background(), job.UploadID, isReelBool, fpHashes, fpOffsets, fingerprintdb.DefaultMinVotes,
		)
		if ferr != nil {
			// Non-fatal: never block an upload on dedupe. Leave the link
			// untouched (fpProcessed=false) rather than clearing it on error.
			w.log.Errorf("fingerprint register job=%s err=%s", job.ID, ferr.Error())
			fpProcessed = false
		} else if res.Matched {
			originalUniqueID = res.OriginalUniqueID
			w.log.Infof("audio matched job=%s upload=%s original=%s votes=%d",
				job.ID, job.UploadID, res.OriginalUniqueID, res.Votes)
		}
	}

	// Embedded song tags (genre / artist / title / album) read by the probe.
	// Genre becomes a CATEGORY so it feeds search + the Mix generator (which
	// scores candidates on shared categories); the rest is kept under
	// metadata["music"] for display and auto playlist titles.
	if videoInfo != nil {
		music := map[string]interface{}{}
		if g := strings.TrimSpace(videoInfo.Genre); g != "" {
			categories = appendCategoryIfMissing(categories, g)
			music["genre"] = g
		}
		if a := strings.TrimSpace(videoInfo.Artist); a != "" {
			music["artist"] = a
		}
		if t := strings.TrimSpace(videoInfo.Title); t != "" {
			music["title"] = t
		}
		if al := strings.TrimSpace(videoInfo.Album); al != "" {
			music["album"] = al
		}
		if len(music) > 0 {
			metadata["music"] = music
		}
	}

	if videoInfo != nil {
		metadata["video"] = map[string]interface{}{
			"width":        videoInfo.Width,
			"height":       videoInfo.Height,
			"aspect_ratio": videoInfo.AspectRatio,
			"codec":        videoInfo.Codec,
			"fps":          videoInfo.Fps,
			"bitrate":      videoInfo.Bitrate,
		}
		metadata["audio"] = map[string]interface{}{
			"codec":       videoInfo.AudioCodec,
			"bitrate":     videoInfo.AudioBitrate,
			"sample_rate": videoInfo.AudioSampleRate,
			"channels":    videoInfo.AudioChannels,
			// has_audio combines the probe (is there an audio stream at all)
			// with the waveform analysis (is there any non-trivial amplitude).
			// The client uses this to grey out the volume button on silent
			// videos  both "video shot with mic muted" and "stock footage
			// with no audio track" land here.
			"has_audio": hasAudio && videoInfo.AudioCodec != "",
		}
	}
	if loudnessInfo != nil {
		metadata["loudness"] = map[string]interface{}{
			"integrated_lufs": loudnessInfo.IntegratedLoudness,
			"true_peak_dbtp":  loudnessInfo.TruePeak,
			"range_lu":        loudnessInfo.LoudnessRange,
		}
	}

	hlsDir := filepath.Join(w.cfg.HLSDir, job.UserID, job.UploadID)
	videoEndpoint := dateFolder + "/" + job.UploadID + "/master.m3u8"

	defaultThumbGH := ""
	if defaultThumbPath != "" {
		defaultThumbGH = ghPrefix + defaultThumbPath
	}
	previewGH := ""
	if hoverPreviewOK {
		previewGH = ghPrefix + ffmpeg.HoverPreviewName
	}

	// Built before any state transition on purpose. embedForFile calls a sidecar
	// and langdetect parses uploader-supplied text, so a blow-up in either has to
	// land while the job is still recoverable rather than in the gap between
	// "queue says done" and "app was told".
	payload := webhook.Payload{
		JobID:               job.ID,
		Status:              "completed",
		UploadID:            job.UploadID,
		UserID:              job.UserID,
		FileName:            job.FileName,
		Endpoint:            videoEndpoint,
		Thumbnails:          thumbnailPaths,
		Duration:            videoDuration,
		IsReel:              isReel,
		IsAdult:             &isAdult,
		ContentFlag:         contentFlag,
		Colors:              vidColors,
		Categories:          categories,
		Tags:                tags,
		Metadata:            metadata,
		DefaultThumbnail:    defaultThumbGH,
		PreviewEndpoint:     previewGH,
		FileSeriesID:        job.FileSeriesID,
		FileSeriesEpisodeID: job.FileSeriesEpisodeID,
		IsNewSeries:         job.IsNewSeries,
		NewEpisodeName:      job.NewEpisodeName,
		ParentEpisodeID:     job.ParentEpisodeID,
		StorageBackend:      storageBackend,
		StorageBucket:       storageBucket,
		Embedding:           w.embedForFile(job, categories, tags, metadata),
		IsMusic:             isMusic,
		FpProcessed:         fpProcessed,
		OriginalUniqueID:    originalUniqueID,
		// Uploader's own words only - the AI caption is always English.
		ContentLanguage: langdetect.Detect(job.Title, job.Description),
	}

	// What lives in R2 for this upload, which is what the user is billed on (it
	// can be 1.5-2x the source for low-bitrate phone videos): the thumbnails,
	// already uploaded, plus every published HLS file. The master is rewritten as
	// qualities land, so only its latest size counts.
	thumbBytes := dirSizeBytes(thumbDir)
	var hlsBytes, masterBytes int64
	storedBytes := func() int64 {
		if n := thumbBytes + hlsBytes + masterBytes; n > 0 {
			return n
		}
		return job.FileSize
	}

	// Each quality goes up as soon as it is encoded, lowest first, and the video
	// goes live with the first one, the way YouTube serves SD while HD is still
	// processing. Viewers pick up the higher qualities on their next load.
	publish := func(newDirs []string, done, total int) error {
		// Nothing more goes up for an upload its owner stopped.
		if w.canceled(job) {
			return ffmpeg.ErrCanceled
		}
		var files []ghlib.BatchFile
		for _, d := range newDirs {
			found, cerr := ghlib.CollectDir(filepath.Join(hlsDir, d), ghPrefix+d+"/")
			if cerr != nil {
				return fmt.Errorf("collect %s: %w", d, cerr)
			}
			files = append(files, found...)
		}
		if uerr := w.uploadBatchR2(context.Background(), files); uerr != nil {
			return uerr
		}
		// Last, so the master never lists a quality whose files are not in R2 yet.
		masterPath := filepath.Join(hlsDir, "master.m3u8")
		if uerr := w.putLocalR2(context.Background(), ghPrefix+"master.m3u8", masterPath); uerr != nil {
			return uerr
		}
		for _, f := range files {
			if st, serr := os.Stat(f.LocalPath); serr == nil {
				hlsBytes += st.Size()
			}
		}
		if st, serr := os.Stat(masterPath); serr == nil {
			masterBytes = st.Size()
		}
		w.log.Infof("published quality %d/%d backend=%s job=%s files=%d", done, total, storageBackend, job.ID, len(files))

		if completed {
			return nil
		}
		payload.FileSize = storedBytes()
		if done < total {
			pct := done * 100 / total
			payload.Progress = &pct
			payload.QualitiesPending = true
		}
		// App first: the queue write is local bookkeeping that cannot resurrect a
		// lost webhook. NotifyJobStatus retries terminal statuses.
		webhook.NotifyJobStatus(payload)
		completed = true
		qualitiesPending = done < total
		// Remembered on the in-flight record: picked up again after a restart,
		// this job must not announce itself a second time.
		job.Live = true
		_ = w.queue.MarkInFlight(context.Background(), job)
		return nil
	}

	w.notifyRunningProgress(job, 58)
	hlsAll, err := ffmpeg.ConvertToHLSAllQualities(result.OutputPath, hlsDir, ffmpeg.HLSOptions{
		// 6s segments (down from 10): the player must fetch a whole segment
		// before it can start, so shorter segments mean a faster first frame,
		// the biggest win for slow connections. Apple's recommended default.
		SegmentTime: 6,
		IsReel:      isReelBool,
		Publish:     publish,
		Canceled:    func() bool { return w.canceled(job) },
	})
	if w.canceled(job) {
		// Stopped by its owner, maybe after going live. The app has removed it,
		// so it never comes back: no qualities_ready, and everything goes.
		qualitiesPending = false
		w.abortCanceled(job, ghPrefix, jobLocal()...)
		return
	}
	if err != nil || !completed {
		// Nothing went live, so this is an ordinary failure.
		reason := "hls finished without publishing"
		if err != nil {
			reason = "hls conversion failed: " + err.Error()
		}
		assembledDir := filepath.Dir(result.OutputPath)
		w.failJob(job, reason, result.OutputPath, assembledDir, filepath.Dir(assembledDir), hlsDir, filepath.Dir(hlsDir), thumbDir, filepath.Dir(thumbDir))
		return
	}
	tierNames := make([]string, len(hlsAll.Tiers))
	for i, t := range hlsAll.Tiers {
		tierNames[i] = fmt.Sprintf("%s(%d segs)", t.TierName, len(t.SegmentFiles))
	}
	w.log.Infof("hls job=%s tiers=[%s]", job.ID, strings.Join(tierNames, ", "))
	if hlsAll.Partial != nil {
		w.log.Errorf("hls stopped early job=%s kept=%d err=%s", job.ID, len(hlsAll.Tiers), hlsAll.Partial.Error())
	}

	processedBytes := storedBytes()
	w.log.Infof("post-processing size job=%s source=%d processed=%d ratio=%.2fx",
		job.ID, job.FileSize, processedBytes,
		func() float64 {
			if job.FileSize == 0 {
				return 0
			}
			return float64(processedBytes) / float64(job.FileSize)
		}())

	// Songs too: their lyrics become the captions. A track with no voice at all
	// gets none, since whisper's speech detector finds nothing to write.
	hasSound := hasAudio && videoInfo != nil && videoInfo.AudioCodec != ""
	w.enqueueCaptions(job, result.OutputPath, ghPrefix, videoDuration, hasSound, isMusic)
	// Separated stems are worth it wherever the visualizer has music to
	// follow, not only on uploads that are music from start to end.
	hasMusic := isMusic || (musicRes != nil && musicRes.MusicSeconds >= stemsMinMusicSeconds)
	w.enqueueStems(job, result.OutputPath, ghPrefix, videoDuration, hasSound && hasMusic)

	// Cleanup local HLS + thumbnail dirs
	_ = os.RemoveAll(hlsDir)
	_ = os.Remove(filepath.Dir(hlsDir))
	_ = os.Remove(w.cfg.HLSDir)
	_ = os.RemoveAll(thumbDir)
	_ = os.Remove(filepath.Dir(thumbDir))
	_ = os.Remove(w.cfg.ThumbnailDir)

	// Cleanup: remove assembled file, then non-recursive parent removes.
	// Never RemoveAll the user dir here  sibling jobs may have their own
	// assembled files in it.
	if err := os.Remove(result.OutputPath); err != nil {
		w.log.Errorf("cleanup assembled file failed job=%s err=%s", job.ID, err.Error())
	} else {
		w.log.Infof("cleanup assembled file job=%s path=%s", job.ID, result.OutputPath)
	}
	assembledDir := filepath.Dir(result.OutputPath)
	_ = os.Remove(assembledDir)
	_ = os.Remove(filepath.Dir(assembledDir))

	if qualitiesPending {
		w.notifyQualitiesReady(job, processedBytes)
		qualitiesPending = false
	}
	_ = w.queue.SetJobStatus(context.Background(), job.ID, "completed")
	w.log.Infof("job complete job=%s user=%s upload=%s duration=%s thumbnails=%d colors=%d tags=%d fingerprints=%d", job.ID, job.UserID, job.UploadID, time.Since(start), len(thumbnailPaths), len(vidColors), len(tags), len(fpHashes))
}

// reelAspectMatch is true for portrait ~9:16 (typical Reels / Shorts / TikTok).
func reelAspectMatch(width, height int) bool {
	if width <= 0 || height <= 0 {
		return false
	}
	if height <= width {
		return false
	}
	r := float64(width) / float64(height)
	const lo, hi = 0.45, 0.68
	return r >= lo && r <= hi
}

// maxVideoSeconds is the longest video the worker processes:
// GOUpload_VIDEO_MAX_HOURS, default 12, the most the caption editor handles.
func maxVideoSeconds() float64 {
	h := env.GetInt64("GOUpload_VIDEO_MAX_HOURS", 12)
	return float64(max(1, min(h, 72))) * 3600
}

// reelMaxSeconds is the hard ceiling for reel duration. Anything longer
// can never be a reel regardless of what the uploader chose. Mirrors the
// 3-minute limit documented in the upload UI.
const reelMaxSeconds = 180

// resolveReel decides the final is_reel flag from (a) the user's chosen
// reelMode and (b) the inferred video shape. Anything over reelMaxSeconds
// is hard-denied  even an explicit "yes" and the auto portrait heuristic.
//
//	"no"   → always false
//	"yes"  → true (duration already known to be under the cap)
//	"auto" → existing heuristic (short OR portrait-9:16)
func resolveReel(reelMode string, seconds float64, width, height int) *bool {
	hasDur := seconds > 0
	hasWH := width > 0 && height > 0
	if !hasDur && !hasWH {
		return nil
	}
	if hasDur && seconds > reelMaxSeconds {
		f := false
		return &f
	}
	switch reelMode {
	case "no":
		f := false
		return &f
	case "yes":
		t := true
		return &t
	}
	// Auto-detect: short clip OR portrait aspect.
	if (hasDur && seconds < 120) || reelAspectMatch(width, height) {
		t := true
		return &t
	}
	f := false
	return &f
}

func isVideo(filename string) bool {
	ext := strings.ToLower(filepath.Ext(filename))
	switch ext {
	case ".mp4", ".webm", ".mkv", ".avi", ".mov", ".wmv", ".flv", ".m4v":
		return true
	}
	return false
}

// dirSizeBytes sums the bytes of every regular file under dir. Used to bill
// the user for the ACTUAL post-processing footprint (HLS ladder + thumbnails)
// instead of the declared source size. Returns 0 on any walk error  the
// caller falls back to the declared size in that case.
func dirSizeBytes(dir string) int64 {
	if dir == "" {
		return 0
	}
	var total int64
	_ = filepath.WalkDir(dir, func(_ string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			return nil
		}
		info, ierr := d.Info()
		if ierr != nil {
			return nil
		}
		total += info.Size()
		return nil
	})
	return total
}

// safeImageObjectName returns a fixed storage name ("image" + a known-good
// extension) so the user's original filename never lands in the object key.
func safeImageObjectName(filename string) string {
	ext := strings.ToLower(filepath.Ext(filename))
	switch ext {
	case ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp":
	default:
		ext = ".jpg"
	}
	return "image" + ext
}

func isImage(filename string) bool {
	ext := strings.ToLower(filepath.Ext(filename))
	switch ext {
	case ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp":
		return true
	}
	return false
}

// hasMediaHeader reports whether the file at path starts like a kind ("image"
// or "video") of file we accept.
func hasMediaHeader(path, kind string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()

	header := make([]byte, security.MediaHeaderLen)
	n, err := io.ReadFull(f, header)
	if err != nil && err != io.ErrUnexpectedEOF {
		return false
	}
	return security.MediaKind(header[:n]) == kind
}

// maxVisionGridBytes caps the preview grid sent to the vision API; the API's
// JSON body limit must hold the ~1.33x base64 inflation.
const maxVisionGridBytes = 6 * 1024 * 1024

var categoryKeywords = map[string][]string{
	"Gaming":        {"game", "gaming", "gameplay", "playthrough", "walkthrough", "fortnite", "minecraft", "valorant", "roblox", "gta", "cod", "apex", "league", "overwatch", "fps", "rpg", "mmorpg", "esports", "speedrun", "stream", "twitch"},
	"Music":         {"music", "song", "beat", "remix", "cover", "acoustic", "instrumental", "rap", "hiphop", "hip-hop", "r&b", "pop", "rock", "edm", "lofi", "lo-fi", "playlist", "album", "lyric", "vocals", "dj", "producer"},
	"Entertainment": {"funny", "comedy", "meme", "skit", "prank", "reaction", "challenge", "vlog", "storytime", "drama", "celebrity", "trending", "viral"},
	"Education":     {"tutorial", "how to", "howto", "learn", "course", "lecture", "explained", "guide", "lesson", "study", "tips", "educational", "science", "history", "math"},
	"Technology":    {"tech", "review", "unboxing", "setup", "pc", "phone", "laptop", "software", "hardware", "coding", "programming", "ai", "robot", "gadget", "apple", "android", "windows"},
	"Sports":        {"sport", "football", "soccer", "basketball", "baseball", "tennis", "boxing", "mma", "ufc", "nba", "nfl", "fifa", "workout", "gym", "fitness", "training", "highlights"},
	"News":          {"news", "breaking", "politics", "election", "update", "report", "journalist", "interview", "debate", "analysis"},
	"Lifestyle":     {"lifestyle", "fashion", "beauty", "makeup", "skincare", "outfit", "haul", "cooking", "recipe", "food", "travel", "vacation", "diy", "home", "decor", "asmr"},
	"Anime":         {"anime", "manga", "otaku", "weeb", "naruto", "one piece", "dragon ball", "attack on titan", "demon slayer", "jujutsu", "cosplay", "waifu"},
	"Film":          {"movie", "film", "trailer", "cinema", "review", "scene", "actor", "director", "netflix", "series", "tv show", "episode", "season"},
	"Automotive":    {"car", "cars", "drift", "racing", "engine", "turbo", "exhaust", "jdm", "supercar", "hypercar", "motorcycle", "bike", "mod", "wrap"},
	"Art":           {"art", "drawing", "painting", "sketch", "digital art", "illustration", "timelapse", "creative", "design", "animation", "3d", "blender"},
	"Nature":        {"nature", "animal", "wildlife", "ocean", "mountain", "forest", "sunset", "landscape", "garden", "pet", "dog", "cat"},
}

// canonicalCategory maps a free-form category string to the canonical
// taxonomy (the keys of categoryKeywords). Clean, stable category names are
// what user_interest_scores keys on  random Vision labels like "Sky" or
// "Smile" used to leak in here and fragment the feed personalization.
func canonicalCategory(s string) (string, bool) {
	needle := strings.ToLower(strings.TrimSpace(s))
	if needle == "" {
		return "", false
	}
	for category := range categoryKeywords {
		if strings.ToLower(category) == needle {
			return category, true
		}
	}
	return "", false
}

func buildVisionData(vr *nsfw.Result, title, description string, userCategories, userTags []string) (categories []string, tags []string, metadata map[string]interface{}) {
	metadata = make(map[string]interface{})
	seen := make(map[string]bool)

	for _, uc := range userCategories {
		uc = strings.TrimSpace(uc)
		if uc != "" && !seen[uc] {
			categories = append(categories, uc)
			seen[uc] = true
		}
	}
	for _, ut := range userTags {
		ut = strings.TrimSpace(ut)
		if ut != "" && !seen[ut] {
			tags = append(tags, ut)
			seen[ut] = true
		}
	}

	if vr.Description != "" {
		metadata["description"] = vr.Description
	}

	if vr.SafeSearch != nil {
		metadata["safeSearch"] = map[string]string{
			"adult":    vr.SafeSearch.Adult,
			"violence": vr.SafeSearch.Violence,
			"racy":     vr.SafeSearch.Racy,
			"spoof":    vr.SafeSearch.Spoof,
			"medical":  vr.SafeSearch.Medical,
		}
	}
	// Tells a reviewer whether a harmful file was ever seen as gore.
	if vr.GoreCheck != "" {
		metadata["goreCheck"] = vr.GoreCheck
	}
	// Explains a SafeSearch adult score that didn't end in a flag, or did.
	if vr.SecondOpinion != "" {
		metadata["adultSecondOpinion"] = vr.SecondOpinion
	}

	// VLM-suggested categories: only accept canonical taxonomy names so the
	// feed's interest profiles stay on a small, consistent category set.
	hadCanonicalCategory := false
	for _, sc := range vr.SuggestedCategories {
		if canon, ok := canonicalCategory(sc); ok && !seen[canon] {
			categories = append(categories, canon)
			seen[canon] = true
			hadCanonicalCategory = true
		}
	}
	for _, st := range vr.SuggestedTags {
		st = strings.TrimSpace(st)
		if st != "" && !seen[st] {
			tags = append(tags, st)
			seen[st] = true
		}
	}

	var labelNames []string
	if len(vr.Labels) > 0 {
		var rawLabels []map[string]interface{}
		// Only confident labels become visible tags: at 0.50 Vision's coin-flip
		// guesses ("Surfboard", "Dancing mouse") were landing as hashtags on
		// unrelated videos. All labels still go to metadata/search regardless.
		const labelTagMinScore = 0.75
		const labelTagMax = 8
		labelTags := 0
		for _, l := range vr.Labels {
			rawLabels = append(rawLabels, map[string]interface{}{
				"name":  l.Name,
				"score": l.Score,
			})
			labelNames = append(labelNames, strings.ToLower(l.Name))
			if l.Score >= labelTagMinScore && labelTags < labelTagMax && !seen[l.Name] {
				tags = append(tags, l.Name)
				seen[l.Name] = true
				labelTags++
			}
		}
		metadata["labels"] = rawLabels
		metadata["labelNames"] = labelNames
	}

	// Keyword-match the user's text AND the AI caption: the VLM often says
	// "a music video of ..." for untagged uploads  a free second witness.
	combined := strings.ToLower(title + " " + description + " " + vr.Description)
	var matchedCategories []string

	for category, keywords := range categoryKeywords {
		for _, kw := range keywords {
			if strings.Contains(combined, kw) {
				matchedCategories = append(matchedCategories, category)
				if !seen[category] {
					categories = append(categories, category)
					seen[category] = true
					hadCanonicalCategory = true
				}
				break
			}
		}
	}

	// Fallback: no canonical category from VLM, keywords, or the uploader
	// promote the strongest vision labels so the file isn't category-less.
	if !hadCanonicalCategory && len(categories) == 0 {
		promoted := 0
		for _, l := range vr.Labels {
			if l.Score >= 0.85 && !seen[l.Name] {
				categories = append(categories, l.Name)
				seen[l.Name] = true
				promoted++
				if promoted >= 3 {
					break
				}
			}
		}
	}

	if title != "" || description != "" {
		metadata["textAnalysis"] = map[string]interface{}{
			"title":             title,
			"description":       description,
			"matchedCategories": matchedCategories,
		}
	}
	if len(vr.SuggestedCategories) > 0 || len(vr.SuggestedTags) > 0 {
		metadata["visionSuggested"] = map[string]interface{}{
			"categories": vr.SuggestedCategories,
			"tags":       vr.SuggestedTags,
		}
	}

	return categories, tags, metadata
}
