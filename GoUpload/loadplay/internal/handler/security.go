package handler

import (
	"crypto/sha256"
	"encoding/hex"
	"strconv"
	"strings"

	"github.com/gofiber/fiber/v2"

	"goupload/loadplay/internal/fingerprint"
	"goupload/loadplay/internal/noncestore"
	"goupload/loadplay/internal/token"
)

// replayFingerprint identifies the requester for nonce binding.
// Combines the network bucket (IP /24+UA hash) with the REQUEST SHAPE
//
//	Sec-Fetch-Site, Sec-Fetch-Mode, Sec-Fetch-Dest, the Accept-Language
//
// triplet, and whether X-App-Origin is set. A private-tab paste of the
// same URL on the same machine shows a different request shape (mode=
// navigate, site=none, dest=document, no X-App-Origin), so the second
// fetch arrives with a DIFFERENT fingerprint than the first and the
// nonce store rejects it.
func replayFingerprint(c *fiber.Ctx) string {
	// No IP bucket. A rotating egress (Private Relay, CGNAT, VPN) changes it
	// between the manifest fetch and the segment fetches, which would reject a
	// viewer's own nonce partway through playback. UA + request shape still
	// separate a real player fetch from an address-bar paste, and Origin +
	// Referer are checked before this.
	uaBucket := fingerprint.Hash(c.Get("User-Agent"))

	// Coarse "is this a real player subresource fetch?" shape.
	// Address-bar paste → navigate|none|document
	// Player fetch     → cors|same-site|empty (or video/audio)
	shape := strings.Join([]string{
		strings.ToLower(strings.TrimSpace(c.Get("Sec-Fetch-Mode"))),
		strings.ToLower(strings.TrimSpace(c.Get("Sec-Fetch-Site"))),
		strings.ToLower(strings.TrimSpace(c.Get("Sec-Fetch-Dest"))),
		boolFlag(c.Get("X-App-Origin") != ""),
	}, "|")
	shapeBucket := fingerprint.Hash(shape)

	return uaBucket + "|" + shapeBucket
}

func boolFlag(b bool) string {
	if b {
		return "1"
	}
	return "0"
}

func safePrefix(s string) string {
	if len(s) <= 6 {
		return s
	}
	return s[:6]
}

func playbackSessionKey(c *fiber.Ctx, rawToken string, tok *token.Playback) string {
	ip := extractClientIP(c)
	h := sha256.Sum256([]byte(rawToken))
	return ip + "|" + tok.FileID + "|" + hex.EncodeToString(h[:8])
}

func enforcePlaybackSecurity(
	c *fiber.Ctx,
	deps ManifestDeps,
	rawToken string,
	tok *token.Playback,
	isManifest bool,
) error {
	// Cast/TV tokens skip the browser-context gate (the TV sends no
	// Origin/Referer). The network and device budgets (below), guest caps and
	// rate limits still apply.
	if !tok.IsCast() {
		ctx := checkPlaybackContext(c, deps)
		if !ctx.OK {
			logPlaybackContext(deps.Log, deps.PlaybackDebug, "playback_context", tok.FileID, c, deps, ctx)
			return deny(c, fiber.StatusForbidden)
		}
		logPlaybackContext(deps.Log, deps.PlaybackDebug, "playback_context", tok.FileID, c, deps, ctx)
	}
	// Nonce binding: a token's nonce is locked to the first fingerprint
	// that uses it. A copy of the URL pasted into another browser /
	// network gets rejected even if the HMAC + expiry are still valid.
	// A cast token gets a few devices: AirPlay opens it on the phone, then the TV.
	if deps.NonceStore != nil && tok.Nonce != "" {
		fp := replayFingerprint(c)
		check := deps.NonceStore.Check
		if tok.IsCast() {
			check = deps.NonceStore.CheckDevice
		}
		if !check(tok.Nonce, fp) {
			deps.Log.Errorf("playback nonce replay unique_id=%s nonce_prefix=%s", tok.FileID, safePrefix(tok.Nonce))
			return deny(c, fiber.StatusUnauthorized)
		}
		if tok.IsCast() {
			network := fingerprint.Hash(fingerprint.IPPrefix(extractClientIP(c)))
			if !deps.NonceStore.CheckIP(tok.Nonce, network, noncestore.MaxNetworksPerCastNonce) {
				deps.Log.Errorf("cast network spread exceeded unique_id=%s nonce_prefix=%s", tok.FileID, safePrefix(tok.Nonce))
				return deny(c, fiber.StatusUnauthorized)
			}
		}
	}
	if tok.IsGuest() && tok.GuestPreviewSeconds() <= 0 {
		deps.Log.Errorf("guest token missing preview cap unique_id=%s", tok.FileID)
		return deny(c, fiber.StatusForbidden)
	}
	if deps.RateLimit == nil {
		return nil
	}
	key := playbackSessionKey(c, rawToken, tok)
	if isManifest {
		if deps.RateLimit.AllowManifest(key) {
			return nil
		}
		deps.Log.Errorf("manifest rate limit unique_id=%s", tok.FileID)
		c.Set("Retry-After", "30")
		return deny(c, fiber.StatusTooManyRequests)
	}
	if deps.RateLimit.AllowSegment(key) {
		return nil
	}
	deps.Log.Errorf("segment rate limit unique_id=%s", tok.FileID)
	c.Set("Retry-After", strconv.Itoa(deps.RateLimit.SegmentRetryAfter(key)))
	return deny(c, fiber.StatusTooManyRequests)
}
