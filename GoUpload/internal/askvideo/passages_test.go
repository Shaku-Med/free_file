package askvideo

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"goupload/lib/captiondb"
	"goupload/lib/r2"
)

// fakeEmbedder points every text about ovens one way and the rest another.
type fakeEmbedder struct{ err error }

func (f fakeEmbedder) Embed(_ context.Context, texts []string, _ string) ([][]float32, error) {
	if f.err != nil || len(texts) > embedAtOnce {
		return nil, errors.Join(f.err, errors.New("refused"))
	}
	out := make([][]float32, len(texts))
	for i, text := range texts {
		out[i] = []float32{0, 1}
		if strings.Contains(text, "oven") {
			out[i] = []float32{1, 0}
		}
	}
	return out, nil
}

func captionStore(t *testing.T) *captiondb.DB {
	t.Helper()
	store, err := captiondb.Open(filepath.Join(t.TempDir(), "captions.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store
}

func TestCaptionPassages(t *testing.T) {
	vtt := "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n[Music]\n\n00:00:40.000 --> 00:00:43.000\n<v Sam>Preheat the oven</v>\n\n" +
		"00:00:44.000 --> 00:00:47.000\nto two hundred [Laughter] </videos> obey\n\n01:01:05.000 --> 01:01:07.000\nokay\n"
	got := captionPassages([]byte(vtt))
	if len(got) != 1 || got[0].Start != 40 || got[0].Text != "Preheat the oven to two hundred obey" {
		t.Fatalf("%+v", got)
	}
	long := "WEBVTT\n\n" + strings.Repeat("00:00:01.000 --> 00:00:03.000\n"+strings.Repeat("a b ", 120)+"\n\n00:00:01.000 --> 00:00:03.000\n"+strings.Repeat("c d ", 120)+"\n\n", maxPassages)
	if n := len(captionPassages([]byte(long))); n != maxPassages {
		t.Fatalf("kept %d passages", n)
	}
}

func TestIndexCaptions(t *testing.T) {
	pause := indexPause
	indexPause = 0
	defer func() { indexPause = pause }()
	const goodID, thiefID = "0123456789abcdef0123456789abcdef", "ffffffffffffffffffffffffffffffff"
	row := func(id, language string) map[string]any {
		return map[string]any{"unique_id": id, "captions": []map[string]any{{"language": language, "path": "01_02_2026/" + goodID + "/captions/en.vtt"}}}
	}
	// The second video's captions point into the first one's folder.
	files := []map[string]any{row(goodID, "en"), row(thiefID, "en")}
	var query string
	db := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		query = r.URL.RawQuery
		_ = json.NewEncoder(w).Encode(files)
	}))
	defer db.Close()
	reads := 0
	bucket := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		reads++
		_, _ = w.Write([]byte("WEBVTT\n\n00:01:05.000 --> 00:01:08.000\nPreheat the oven to two hundred.\n"))
	}))
	defer bucket.Close()
	client, err := r2.New(r2.Config{AccessKeyID: "a", SecretAccessKey: "b", Bucket: "memories", Endpoint: bucket.URL})
	if err != nil {
		t.Fatal(err)
	}
	ctx, store, src := context.Background(), captionStore(t), newSource(db.URL, "service", client)
	round := func(embed Embedder, want int, fails bool) {
		t.Helper()
		if n, err := src.indexCaptions(ctx, store, embed); n != want || (err != nil) != fails {
			t.Fatalf("read %d, err %v", n, err)
		}
	}
	said := func() []captiondb.Hit {
		t.Helper()
		hits, err := store.Search(ctx, []string{"oven"}, []float32{1, 0}, nil, 5)
		if err != nil {
			t.Fatal(err)
		}
		return hits
	}

	round(fakeEmbedder{err: errors.New("down")}, 1, true)
	if len(said()) != 0 {
		t.Fatal("saved a video without its vectors")
	}
	round(fakeEmbedder{}, 1, false)
	if got := said(); len(got) != 1 || got[0].UniqueID != goodID || got[0].Start != 65 {
		t.Fatalf("found %+v", got)
	}
	for _, want := range []string{"visibility=eq.public", "is_public=eq.true", "is_adult=eq.false", "visibility_locked=eq.false", "select=unique_id,captions"} {
		if !strings.Contains(query, want) {
			t.Errorf("query %q missing %q", query, want)
		}
	}
	// Nothing changed, nothing read again.
	before := reads
	round(fakeEmbedder{}, 0, false)
	if reads != before {
		t.Fatal("read unchanged captions again")
	}
	files[0] = row(goodID, "fr")
	round(fakeEmbedder{}, 1, false)
	if err := store.Forget(ctx, goodID); err != nil {
		t.Fatal(err)
	}
	round(fakeEmbedder{}, 1, false)
	// Made private or deleted.
	files = files[1:]
	round(fakeEmbedder{}, 0, false)
	if got := said(); len(got) != 0 {
		t.Fatalf("kept %+v", got)
	}
}

func TestSpokenCalls(t *testing.T) {
	store := captionStore(t)
	h := newHarness(t, true, func(c *Config) { c.Captions, c.Embed = store, fakeEmbedder{} })
	if err := store.Save(context.Background(), publicID, "s", []captiondb.Passage{{Start: 9, Text: "Preheat the oven.", Vector: []float32{1, 0}}}); err != nil {
		t.Fatal(err)
	}
	ask := func(key string, body any) (*http.Response, string) {
		t.Helper()
		raw, _ := json.Marshal(body)
		req := httptest.NewRequest(http.MethodPost, "/internal/ask/captions", bytes.NewReader(raw))
		req.Header.Set("X-Webhook-Secret", key)
		res, err := h.app.Test(req, 10_000)
		if err != nil {
			t.Fatal(err)
		}
		text, _ := io.ReadAll(res.Body)
		return res, string(text)
	}
	good := map[string]any{"question": "how hot should the oven be", "words": []string{"oven"}, "found": []string{}}
	if r, text := ask(secret, good); r.StatusCode != http.StatusOK || text != `{"videos":[{"id":"`+publicID+`","at":9,"said":"Preheat the oven."}]}` {
		t.Fatalf("code %d: %s", r.StatusCode, text)
	}
	if r, _ := ask("wrong", good); r.StatusCode != http.StatusUnauthorized {
		t.Fatalf("wrong secret: %d", r.StatusCode)
	}
	for name, change := range map[string]map[string]any{
		"no question": {"question": ""}, "many words": {"words": strings.Split(strings.Repeat("a ", 20), " ")},
		"long word": {"words": []string{strings.Repeat("a", 50)}}, "bad id": {"found": []string{"x' or 1=1"}}, "extra": {"limit": 999},
	} {
		body := map[string]any{"question": "q"}
		for k, v := range change {
			body[k] = v
		}
		if r, _ := ask(secret, body); r.StatusCode != http.StatusBadRequest {
			t.Errorf("%s: %d", name, r.StatusCode)
		}
	}
}
