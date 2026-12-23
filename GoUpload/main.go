package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/gofiber/fiber/v2/middleware/limiter"
	"github.com/google/go-github/v62/github"
	"goupload/internal/acoustidhook"
	"goupload/internal/askvideo"
	"goupload/internal/captions"
	"goupload/internal/commentimg"
	"goupload/internal/embedproxy"
	"goupload/internal/middleware"
	"goupload/internal/profilepic"
	"goupload/internal/purge"
	"goupload/internal/testpage"
	"goupload/internal/thumbnail"
	"goupload/internal/upload"
	"goupload/internal/worker"
	acoustidlib "goupload/lib/acoustid"
	"goupload/lib/captiondb"
	embedlib "goupload/lib/embed"
	"goupload/lib/env"
	"goupload/lib/fingerprintdb"
	ghlib "goupload/lib/github"
	"goupload/lib/logger"
	musiclib "goupload/lib/musicdetect"
	"goupload/lib/nsfwstrikes"
	"goupload/lib/queue"
	"goupload/lib/r2"
	stemslib "goupload/lib/stems"
	"goupload/lib/transcribe"
	"goupload/lib/usercap"
)

// fingerprintDBPath is the SQLite fingerprint file. In the container this is on
// a docker volume (FINGERPRINT_DB_PATH=/data/fingerprints/fp.db) so it survives
// restarts and reboots.
func fingerprintDBPath() string {
	return env.Get("FINGERPRINT_DB_PATH", "upload/fingerprints/fp.db")
}

// positiveEnvInt reads an optional limit. A value that is set but is not a
// positive whole number stops startup instead of quietly using the default.
func positiveEnvInt(key string, fallback int64) int64 {
	raw := strings.TrimSpace(env.Get(key, ""))
	if raw == "" {
		return fallback
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n <= 0 {
		log.Fatalf("%s must be a positive whole number", key)
	}
	return n
}

func main() {
	_ = env.Load(".env")
	appLog := logger.New(2048)

	// One-time migration: pull the Supabase audio_fingerprints table into the
	// local SQLite store, then exit. Run once after deploying and before
	// dropping the Supabase table:
	//   docker exec -e SUPABASE_URL=... -e SUPABASE_SERVICE_KEY=... goupload \
	//     /app/goupload -migrate-fingerprints
	// Queue AI stems for music published before the sidecar existed; see backfill_stems.go.
	if len(os.Args) > 1 && os.Args[1] == "-backfill-stems" {
		if err := runStemsBackfill(os.Args[2:]); err != nil {
			log.Fatalf("stems backfill: %v", err)
		}
		return
	}
	for _, a := range os.Args[1:] {
		if a == "-migrate-fingerprints" || a == "--migrate-fingerprints" {
			if err := runFingerprintMigration(fingerprintDBPath(), appLog); err != nil {
				log.Fatalf("fingerprint migration failed: %v", err)
			}
			return
		}
	}

	// Local SQLite fingerprint store + matcher (replaces the Supabase table).
	// Best-effort infrastructure: if it can't open (e.g. volume permissions),
	// the uploader MUST still run  duplicate detection just goes dark until
	// it's fixed. Never crash the whole service on it.
	var fpDB *fingerprintdb.DB
	fpDBPath := fingerprintDBPath()
	if err := os.MkdirAll(filepath.Dir(fpDBPath), 0o755); err != nil {
		appLog.Errorf("fingerprint db dir unavailable, dedup disabled: %v", err)
	} else if opened, oerr := fingerprintdb.Open(fpDBPath, env.GetInt64("FINGERPRINT_DB_MAX_BYTES", 10<<30)); oerr != nil {
		appLog.Errorf("fingerprint db open failed, dedup disabled: %v", oerr)
	} else {
		fpDB = opened
		defer fpDB.Close()
		if n, cerr := fpDB.Count(context.Background()); cerr == nil {
			appLog.Infof("fingerprint db ready path=%s rows=%d", fpDBPath, n)
		}
	}

	redisAddr := env.Get("REDIS_ADDR", "localhost:6379")
	redisPass := env.Get("REDIS_PASSWORD", "")
	if env.IsProd() && redisPass == "" {
		log.Fatal("REDIS_PASSWORD must be set when APP_ENV=production")
	}
	q, err := queue.NewClient(redisAddr, redisPass, 0, "upload_jobs")
	if err != nil {
		log.Fatalf("redis connection failed: %v", err)
	}
	defer q.Close()

	chunksDir := "upload/temp"
	outputDir := "upload/assembled"

	manager := upload.NewManager(upload.ManagerConfig{
		BaseDir:       chunksDir,
		MaxDiskBytes:  40 << 30,
		MaxConcurrent: 10,
		ChunkSize:     25 << 20,
		MaxFileBytes:  positiveEnvInt("MAX_UPLOAD_BYTES", upload.MaxFileBytesDefault),
		MinFreeBytes:  positiveEnvInt("UPLOAD_MIN_FREE_BYTES", 2<<30),
	})

	nsfwAPI := env.Get("NSFW_API_URL", "http://localhost:3004/api/nsfw/detect")
	webhookSecret := env.Get("UPLOAD_WEBHOOK_SECRET", "")
	// Without these every upload is refused by the app or never published, so
	// production stops here instead of running half broken.
	if env.IsProd() && (webhookSecret == "" || strings.TrimSpace(env.Get("APP_BASE_URL", "")) == "") {
		log.Fatal("UPLOAD_WEBHOOK_SECRET and APP_BASE_URL must be set when APP_ENV=production")
	}

	// Local embedding sidecar (semantic search). Optional: when EMBED_API_URL
	// is unset everything degrades to lexical-only search.
	embedClient := embedlib.NewClient(env.Get("EMBED_API_URL", ""), env.Get("EMBED_API_SECRET", ""))
	if embedClient.Enabled() {
		appLog.Infof("embed client ready url=%s", env.Get("EMBED_API_URL", ""))
	}

	// Local MusicDetector sidecar: the source of truth for is_music. Optional:
	// when MUSIC_API_URL is unset, is_music falls back to the stems heuristic.
	musicClient := musiclib.NewClient(env.Get("MUSIC_API_URL", ""), env.Get("MUSIC_API_SECRET", ""))
	if musicClient.Enabled() {
		appLog.Infof("music detector client ready url=%s", env.Get("MUSIC_API_URL", ""))
	}

	// Local StemsAPI sidecar: Demucs stems for the visualizer. Optional: when
	// STEMS_API_URL is unset uploads keep the instant full mix analysis. Asked
	// for with a missing secret, it stays off rather than call out unsigned.
	stemsURL := env.Get("STEMS_API_URL", "")
	stemsClient := stemslib.NewClient(stemsURL, env.Get("STEMS_API_SECRET", ""))
	if stemsClient.Enabled() {
		appLog.Infof("stems client ready url=%s", stemsURL)
	} else if stemsURL != "" && stemsURL != "disabled" {
		appLog.Errorf("stems off: STEMS_API_SECRET is not set")
	}

	// Local AcoustID sidecar: song metadata for music uploads. Defaults to the
	// local sidecar (same idea as NSFW_API_URL). Set ACOUSTID_API_URL=disabled
	// to turn it off. Soft-fails if the sidecar is down.
	acoustidURL := env.Get("ACOUSTID_API_URL", "http://127.0.0.1:3009")
	acoustidClient := acoustidlib.NewClient(acoustidURL, env.Get("ACOUSTID_API_SECRET", ""))
	if acoustidClient.Enabled() {
		appLog.Infof("acoustid client ready url=%s", acoustidURL)
	}

	ghToken := env.Get("GITHUB_TOKEN", "")
	ghOwner := env.Get("GITHUB_OWNER", "")
	ghRepo := strings.TrimSpace(env.Get("GITHUB_REPO", ""))
	if ghToken != "" && ghOwner != "" && ghRepo == "" {
		log.Fatal("GITHUB_REPO must be set when GITHUB_TOKEN and GITHUB_OWNER are set")
	}

	strikeMax := env.GetInt("NSFW_STRIKE_MAX", 20)
	strikeWindow := time.Duration(env.GetInt64("NSFW_STRIKE_WINDOW_SEC", 3600)) * time.Second
	nsfwStrikes := nsfwstrikes.New(q.Redis(), strikeMax, strikeWindow)
	if nsfwStrikes.Enabled() {
		appLog.Infof("nsfw strike limiter max=%d window=%s", strikeMax, strikeWindow)
	}
	userCaps := usercap.New(q.Redis())
	newUploadCaps := usercap.NewUploads(
		positiveEnvInt("UPLOADS_PER_HOUR", usercap.DefaultUploadsPerHour),
		positiveEnvInt("UPLOADS_PER_DAY", usercap.DefaultUploadsPerDay),
	)

	// Every new upload goes to R2. GitHub is kept only to delete files stored
	// there before the move; nothing new is written to it.
	r2Client := r2.FromEnv()
	if r2Client == nil {
		log.Fatal("R2 is not configured (need R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, and R2_ACCOUNT_ID or R2_ENDPOINT)")
	}
	appLog.Infof("r2 client ready bucket=%s", r2Client.Bucket())

	var ghClient *github.Client
	if ghToken != "" && ghOwner != "" {
		ghClient = ghlib.NewClient(ghlib.Config{Token: ghToken, Owner: ghOwner, Repo: ghRepo})
	}

	// Auto captions (whisper.cpp). Off unless WHISPER_MODEL is set; asked for
	// but missing a piece, they stay off and say why.
	transcriber, terr := transcribe.FromEnv()
	if terr == nil && transcriber != nil && (env.Get("APP_BASE_URL", "") == "" || webhookSecret == "") {
		terr = fmt.Errorf("APP_BASE_URL and UPLOAD_WEBHOOK_SECRET are needed to publish them")
	}
	if terr != nil {
		appLog.Errorf("auto captions off: %s", terr.Error())
		transcriber = nil
	} else if transcriber != nil {
		appLog.Infof("auto captions ready model=%s dtw=%s threads=%d nice=%d max=%.0fs",
			filepath.Base(transcriber.Model), transcriber.DTW, transcriber.Threads, transcriber.Nice, transcriber.MaxSeconds)
	}

	wcfg := worker.Config{
		ChunksDir:     chunksDir,
		OutputDir:     outputDir,
		TempDir:       "upload/temp_processing",
		HLSDir:        "upload/hls",
		ThumbnailDir:  "upload/thumbnails",
		AcoustIDDir:   "upload/acoustid",
		NSFWApiURL:    nsfwAPI,
		NSFWApiSecret: webhookSecret,
		R2:            r2Client,
		Embed:         embedClient,
		Music:         musicClient,
		AcoustID:      acoustidClient,
		Fingerprints:  fpDB,
		Transcriber:   transcriber,
		CaptionsDir:   "upload/captions",
		Stems:         stemsClient,
		StemsDir:      "upload/stems",
	}
	w := worker.New(q, appLog, wcfg)
	pool := worker.NewPool(w, worker.PoolConfig{
		MinWorkers:     env.GetInt("WORKER_MIN", 1),
		MaxWorkers:     env.GetInt("WORKER_MAX", 6),
		InitialWorkers: env.GetInt("WORKER_INITIAL", 2),
	})
	pool.Start()

	app := fiber.New(fiber.Config{
		BodyLimit:      int(upload.ChunkSizeBytes),
		ReadBufferSize: 1024 * 1024,
		ReadTimeout:    90 * time.Second,
		WriteTimeout:   90 * time.Second,
		IdleTimeout:    60 * time.Second,
	})

	// Fiber's limiter middleware sets X-RateLimit-Limit/Remaining/Reset on every
	// response and this version has no option to turn that off. Publishing the
	// live budget lets an attacker map our throttle thresholds, so strip those
	// headers on the way out. Registered first, so it unwinds LAST  after the
	// limiter has set them.
	app.Use(func(c *fiber.Ctx) error {
		err := c.Next()
		c.Response().Header.Del("X-RateLimit-Limit")
		c.Response().Header.Del("X-RateLimit-Remaining")
		c.Response().Header.Del("X-RateLimit-Reset")
		return err
	})

	// CORS: allow app origin for browser uploads.
	//
	// SECURITY: Access-Control-Allow-Credentials: true MUST NEVER be combined with a
	// reflective / wildcard origin policy  doing so lets any website the user visits
	// make authenticated requests against this server and read the responses. We only
	// send credentials when the request's Origin is in an explicit allowlist; any other
	// accepted origin (dev-mode reflection, "*") is served WITHOUT credentials.
	corsOrigins := env.Get("CORS_ORIGINS", env.Get("APP_BASE_URL", "http://localhost:3000"))
	if corsOrigins == "" {
		corsOrigins = "*"
	}
	origins := corsOrigins

	isInExplicitAllowlist := func(origin string) bool {
		if origins == "" || origins == "*" || origin == "" {
			return false
		}
		for _, o := range strings.Split(origins, ",") {
			if strings.TrimSpace(o) == origin {
				return true
			}
		}
		return false
	}

	app.Use(func(c *fiber.Ctx) error {
		origin := c.Get("Origin")
		allow := false
		if isInExplicitAllowlist(origin) {
			allow = true
			c.Set("Access-Control-Allow-Credentials", "true")
		} else if origin != "" && (env.IsDev() || origins == "*") {
			// Reflective allow: no credentials  browsers will refuse authenticated
			// cross-origin reads, which is the desired safe default.
			allow = true
		}
		if allow {
			c.Set("Access-Control-Allow-Origin", origin)
			c.Set("Vary", "Origin")
			if c.Method() == fiber.MethodOptions {
				c.Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD")
				c.Set("Access-Control-Allow-Headers", "Accept, Authorization, Content-Type, X-Upload-ID, X-Chunk-Index, X-User-ID")
				c.Set("Access-Control-Max-Age", "600")
				return c.SendStatus(fiber.StatusNoContent)
			}
		} else if c.Method() == fiber.MethodOptions {
			return c.SendStatus(fiber.StatusForbidden)
		}
		return c.Next()
	})

	app.Use("/api/upload", middleware.AuthUpload())
	app.Use("/api/thumbnail", middleware.AuthUpload())
	app.Use("/api/comment-image", middleware.AuthUpload())
	app.Use("/api/profilepic", middleware.AuthUpload())
	app.Use("/api/captions", middleware.AuthUpload())

	// Per-user rate limit for upload endpoints. Keyed by authenticated userID (set by
	// AuthUpload above), falling back to IP for anything that slips through. The chunk
	// endpoint dominates traffic, so the budget (300/min) is sized for resumable uploads
	// of multi-chunk files while still cutting off abuse.
	uploadLimiter := limiter.New(limiter.Config{
		Max:        300,
		Expiration: 1 * time.Minute,
		KeyGenerator: func(c *fiber.Ctx) string {
			if v, ok := c.Locals(middleware.LocalsUserID).(string); ok && v != "" {
				return "u:" + v
			}
			return "ip:" + c.IP()
		},
		LimitReached: func(c *fiber.Ctx) error {
			c.Set("Retry-After", "60")
			return c.Status(fiber.StatusTooManyRequests).JSON(fiber.Map{"error": "rate_limited"})
		},
	})
	app.Use("/api/upload", uploadLimiter)
	app.Use("/api/thumbnail", uploadLimiter)
	app.Use("/api/comment-image", uploadLimiter)
	app.Use("/api/profilepic", uploadLimiter)

	captionLimiter := limiter.New(limiter.Config{
		Max:        30,
		Expiration: 1 * time.Minute,
		KeyGenerator: func(c *fiber.Ctx) string {
			if v, ok := c.Locals(middleware.LocalsUserID).(string); ok && v != "" {
				return "u:" + v
			}
			return "ip:" + c.IP()
		},
		LimitReached: func(c *fiber.Ctx) error {
			c.Set("Retry-After", "60")
			return c.Status(fiber.StatusTooManyRequests).JSON(fiber.Map{"error": "rate_limited"})
		},
	})
	app.Use("/api/captions", captionLimiter)
	supabaseURL := strings.TrimSpace(env.EnvValidator("SUPABASE_URL"))
	supabaseKey := strings.TrimSpace(env.EnvValidator("SUPABASE_SERVICE_ROLE_KEY"))
	if supabaseKey == "" {
		supabaseKey = strings.TrimSpace(env.EnvValidator("SUPABASE_ANON_KEY"))
	}
	if env.IsProd() && (supabaseURL == "" || supabaseKey == "") {
		log.Fatal("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_ANON_KEY) must be set when APP_ENV=production")
	}
	upload.RegisterRoutes(app, manager, q, appLog, upload.Options{Caps: userCaps, NewUploads: newUploadCaps})
	embedproxy.RegisterRoutes(app, appLog, embedClient, webhookSecret)
	askCfg := askvideo.Config{
		SupabaseURL:   supabaseURL,
		SupabaseKey:   supabaseKey,
		R2:            r2Client,
		WebhookSecret: webhookSecret,
		Caps:          userCaps,
		Conversations: askvideo.NewRedisConversations(q.Redis()),
	}
	// Assigned only when set: a nil *Groq inside the interface would not read as nil.
	if g := askvideo.NewGroq(env.Get("GROQ_API_KEYS", ""), env.Get("ASK_MODEL", "")); g != nil {
		askCfg.Model = g
	}
	if env.Get("ASK_LOOKUP", "on") != "off" {
		askCfg.Search = askvideo.NewWikipedia()
	}
	// Beside the fingerprints, on the volume that outlives the container.
	captionDB, err := captiondb.Open(filepath.Join(filepath.Dir(fpDBPath), "captions.db"))
	if err != nil {
		appLog.Errorf("caption search off: %s", err.Error())
	} else {
		defer captionDB.Close()
	}
	if captionDB != nil && embedClient.Enabled() {
		askCfg.Captions, askCfg.Embed = captionDB, embedClient
		go askvideo.IndexCaptions(context.Background(), appLog, askCfg)
	}
	go askvideo.FindMoments(context.Background(), appLog, askCfg, pool.Busy)
	askvideo.RegisterRoutes(app, appLog, askCfg)
	thumbnail.RegisterRoutes(app, appLog, thumbnail.Config{
		NSFWApiURL:    nsfwAPI,
		NSFWApiSecret: webhookSecret,
		Strikes:       nsfwStrikes,
		Caps:          userCaps,
		AssembledRoot: outputDir,
		R2:            r2Client,
		SupabaseURL:   supabaseURL,
		SupabaseKey:   supabaseKey,
	})
	commentimg.RegisterRoutes(app, appLog, commentimg.Config{
		GitHubClient:  ghClient,
		GitHubOwner:   ghOwner,
		NSFWApiURL:    nsfwAPI,
		NSFWApiSecret: webhookSecret,
		Strikes:       nsfwStrikes,
		Caps:          userCaps,
		R2:            r2Client,
		SupabaseURL:   supabaseURL,
		SupabaseKey:   supabaseKey,
		WebhookSecret: webhookSecret,
	})
	profilepic.RegisterRoutes(app, appLog, profilepic.Config{
		NSFWApiURL:    nsfwAPI,
		NSFWApiSecret: webhookSecret,
		Strikes:       nsfwStrikes,
		Caps:          userCaps,
		SupabaseURL:   supabaseURL,
		SupabaseKey:   supabaseKey,
		R2:            r2Client,
	})
	captions.RegisterRoutes(app, appLog, captions.Config{
		GitHubClient: ghClient,
		GitHubOwner:  ghOwner,
		AppBaseURL:   env.Get("APP_BASE_URL", "http://localhost:3000"),
		AppSecret:    webhookSecret,
		R2:           r2Client,
		Search:       captionDB,
	})
	purge.RegisterRoutes(app, webhookSecret, purge.Config{
		GitHubClient: ghClient,
		GitHubOwner:  ghOwner,
		GitHubBranch: env.Get("GITHUB_BRANCH", "main"),
		R2:           r2Client,
		Log:          appLog,
		Queue:        q,
	})
	acoustidhook.RegisterRoutes(app, acoustidhook.Config{
		ThumbnailDir:  "upload/thumbnails",
		R2:            r2Client,
		WebhookSecret: webhookSecret,
		Log:           appLog,
	})

	// Liveness/readiness probe. Public, no auth: Docker/compose healthchecks and
	// load balancers hit GET /health. Without this the catch-all 404s the probe
	// and the container is reported unhealthy.
	app.Get("/health", func(c *fiber.Ctx) error {
		return c.JSON(fiber.Map{"status": "ok"})
	})

	if env.IsDev() {
		testpage.RegisterRoutes(app)
	}

	// Unmatched routes only (must be registered after all real routes).
	app.Use(func(c *fiber.Ctx) error {
		return c.Status(fiber.StatusNotFound).JSON(fiber.Map{
			"message": "This endpoint is not available",
		})
	})

	port := env.Get("PORT", "3003")

	go func() {
		if err := app.Listen(":" + port); err != nil {
			log.Printf("server error: %v", err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	<-stop

	appLog.Infof("shutting down")
	pool.Stop()
	_ = app.Shutdown()
}
