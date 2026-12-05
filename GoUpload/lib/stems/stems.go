// Package stems talks to the StemsAPI sidecar, which separates a track into
// drums, bass, other and vocals with Demucs and measures each instrument band
// of the result. Same trust model as lib/musicdetect: private network, shared
// secret, never the internet. Disabled when STEMS_API_URL is unset. The same
// sidecar also describes a track's style (describe.go).
package stems

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"strings"
	"time"

	"goupload/lib/ffmpeg"
)

// ErrBusy means the sidecar is already working on as many tracks as it takes.
var ErrBusy = errors.New("stems api busy")

// ErrUnreachable means no connection could be made: the sidecar is down or
// still loading its model, as right after every deploy, so the track itself
// is not at fault.
var ErrUnreachable = errors.New("stems api unreachable")

// A 20 minute track at ~43 frames a second, five bands of short numbers.
const maxResponseBytes = 16 << 20

type Client struct {
	apiURL      string
	describeURL string
	secret      string
	http        *http.Client
}

func NewClient(apiURL, secret string) *Client {
	return &Client{
		apiURL:      apiURL,
		describeURL: siblingURL(apiURL, "describe"),
		secret:      secret,
		// Separation runs at about real time on two cores; the caller's context
		// sets the real deadline per track.
		http: &http.Client{Timeout: 90 * time.Minute},
	}
}

// siblingURL swaps the last path element of STEMS_API_URL (the /separate
// endpoint) for name, or gives "" when that isn't an http URL.
func siblingURL(apiURL, name string) string {
	u, err := url.Parse(strings.TrimSpace(apiURL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return ""
	}
	u.Path = path.Join("/", path.Dir(u.Path), name)
	u.RawPath, u.RawQuery, u.Fragment = "", "", ""
	return u.String()
}

func (c *Client) Enabled() bool {
	return c != nil && c.apiURL != "" && c.apiURL != "disabled" && c.secret != ""
}

// Separate sends the FLAC file at path to the sidecar as the raw request body
// and returns its band curves. They still need ffmpeg.StemsDocFromSeparated
// to be checked.
func (c *Client) Separate(ctx context.Context, path string) (*ffmpeg.SeparatedBands, error) {
	if !c.Enabled() {
		return nil, errors.New("stems api disabled")
	}
	raw, err := c.post(ctx, c.apiURL, path, maxResponseBytes)
	if err != nil {
		return nil, err
	}
	var out ffmpeg.SeparatedBands
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("stems api answer: %w", err)
	}
	return &out, nil
}

// post sends the file at path as the raw body and returns the answer.
func (c *Client) post(ctx context.Context, endpoint, path string, limit int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, f)
	if err != nil {
		return nil, err
	}
	req.ContentLength = info.Size()
	req.Header.Set("Content-Type", "audio/flac")
	req.Header.Set("X-Internal-Secret", c.secret)

	res, err := c.http.Do(req)
	if err != nil {
		var op *net.OpError
		if errors.As(err, &op) && op.Op == "dial" {
			return nil, fmt.Errorf("%w: %v", ErrUnreachable, op.Err)
		}
		return nil, fmt.Errorf("stems api request failed: %w", err)
	}
	defer res.Body.Close()

	if res.StatusCode == http.StatusServiceUnavailable {
		return nil, ErrBusy
	}
	if res.StatusCode != http.StatusOK {
		snippet, _ := io.ReadAll(io.LimitReader(res.Body, 300))
		return nil, fmt.Errorf("stems api HTTP %d: %s", res.StatusCode, string(snippet))
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > limit {
		return nil, errors.New("stems api answer too large")
	}
	return raw, nil
}
