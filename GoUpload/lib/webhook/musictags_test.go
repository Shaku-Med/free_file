package webhook

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"goupload/lib/stems"
)

func TestSendMusicTags(t *testing.T) {
	status := http.StatusOK
	var got MusicTags
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/internal/music-tags" || r.Header.Get("X-Webhook-Secret") != "test-secret" {
			http.Error(w, "no", http.StatusUnauthorized)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&got)
		w.WriteHeader(status)
	}))
	defer srv.Close()
	t.Setenv("APP_BASE_URL", srv.URL)
	t.Setenv("UPLOAD_WEBHOOK_SECRET", "test-secret")

	p := MusicTags{
		UploadID: "0123456789abcdef0123456789abcdef",
		UserID:   "user",
		Music:    &stems.Description{Version: 2, IsMusic: true, Tags: "amapiano, 112 bpm"},
	}
	if err := SendMusicTags(context.Background(), p); err != nil {
		t.Fatal(err)
	}
	if got.UploadID != p.UploadID || got.Music == nil || got.Music.Tags != "amapiano, 112 bpm" {
		t.Fatalf("app got %+v", got)
	}

	status = http.StatusForbidden
	if err := SendMusicTags(context.Background(), p); !errors.Is(err, ErrMusicTagsRejected) {
		t.Fatalf("403: got %v, want ErrMusicTagsRejected", err)
	}
	status = http.StatusServiceUnavailable
	if err := SendMusicTags(context.Background(), p); err == nil || errors.Is(err, ErrMusicTagsRejected) {
		t.Fatalf("503: got %v, want a retryable error", err)
	}

	t.Setenv("UPLOAD_WEBHOOK_SECRET", "")
	if err := SendMusicTags(context.Background(), p); err == nil {
		t.Fatal("no secret: must not send")
	}
}
