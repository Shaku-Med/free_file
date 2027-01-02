package handler

import (
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gofiber/fiber/v2"

	"goupload/lib/logger"
	"goupload/loadplay/internal/noncestore"
	"goupload/loadplay/internal/token"
)

// A TV link works at home on the phone and the TV, and dies once it is passed
// around to more networks or more kinds of device.
func TestCastLinkStopsWhenShared(t *testing.T) {
	newApp := func() *fiber.App {
		deps := ManifestDeps{Log: logger.New(16), NonceStore: noncestore.New(time.Minute, 100)}
		tok := &token.Playback{FileID: "f", UserID: "u", Nonce: "n", Cast: 1}
		app := fiber.New(fiber.Config{ErrorHandler: func(*fiber.Ctx, error) error { return nil }})
		app.Get("/", func(c *fiber.Ctx) error {
			if err := enforcePlaybackSecurity(c, deps, "raw", tok, true); err != nil {
				return err
			}
			return c.SendStatus(fiber.StatusOK)
		})
		return app
	}
	get := func(app *fiber.App, ip, ua string) int {
		req := httptest.NewRequest("GET", "/", nil)
		req.Header.Set("X-Forwarded-For", ip)
		req.Header.Set("User-Agent", ua)
		res, err := app.Test(req)
		if err != nil {
			t.Fatal(err)
		}
		return res.StatusCode
	}

	networks := newApp()
	for _, ip := range []string{"203.0.113.5", "2001:db8:1:2::9", "198.51.100.7", "192.0.2.4", "203.0.113.80"} {
		if got := get(networks, ip, "tv"); got != fiber.StatusOK {
			t.Fatalf("%s refused inside the budget: %d", ip, got)
		}
	}
	if got := get(networks, "100.64.0.1", "tv"); got != fiber.StatusUnauthorized {
		t.Fatalf("fifth network got %d, want 401", got)
	}
	if got := get(networks, "203.0.113.5", "tv"); got != fiber.StatusOK {
		t.Fatalf("home network lost its link: %d", got)
	}

	devices := newApp()
	for _, ua := range []string{"phone", "phone-media", "tv", "tv-media"} {
		if got := get(devices, "203.0.113.5", ua); got != fiber.StatusOK {
			t.Fatalf("%s refused inside the budget: %d", ua, got)
		}
	}
	if got := get(devices, "203.0.113.5", "stranger"); got != fiber.StatusUnauthorized {
		t.Fatalf("fifth device got %d, want 401", got)
	}
}
