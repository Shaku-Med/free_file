package stems

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const goodDescription = `{"version":2,"is_music":true,"music":0.91,
 "families":[{"name":"african","score":0.71},{"name":"electronic","score":0.2}],
 "genres":[{"name":"amapiano","family":"african","score":0.52}],
 "moods":[{"name":"tender","score":0.1}],
 "instruments":["piano","synth"],
 "vocals":"male vocals","bpm":112,"seconds":212.4,
 "tags":"amapiano, african, male vocals, piano, synth, tender, 112 bpm",
 "description":"Tender amapiano with piano and synth, male vocals, around 112 BPM."}`

func TestSiblingURL(t *testing.T) {
	cases := map[string]string{
		"http://stemsapi:3010/separate": "http://stemsapi:3010/describe",
		"http://stemsapi:3010":          "http://stemsapi:3010/describe",
		"https://x/a/separate?k=v#f":    "https://x/a/describe",
		"disabled":                      "",
		"":                              "",
		"ftp://x/separate":              "",
	}
	for in, want := range cases {
		if got := siblingURL(in, "describe"); got != want {
			t.Errorf("siblingURL(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestDescribeSendsToDescribe(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/describe" || r.Header.Get("X-Internal-Secret") != "s3cret" {
			http.Error(w, "no", http.StatusUnauthorized)
			return
		}
		_, _ = w.Write([]byte(goodDescription))
	}))
	defer srv.Close()

	got, err := NewClient(srv.URL+"/separate", "s3cret").Describe(context.Background(), audioFile(t))
	if err != nil {
		t.Fatal(err)
	}
	if got.Genres[0].Name != "amapiano" || got.BPM == nil || *got.BPM != 112 || len(got.Instruments) != 2 {
		t.Fatalf("bad answer %+v", got)
	}
}

func TestDescribeRefusesOddAnswers(t *testing.T) {
	body := ""
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(body))
	}))
	defer srv.Close()
	c := NewClient(srv.URL+"/separate", "s3cret")
	path := audioFile(t)

	bad := map[string]string{
		"version":       strings.Replace(goodDescription, `"version":2`, `"version":1`, 1),
		"markup":        strings.Replace(goodDescription, `"name":"amapiano"`, `"name":"<b>amapiano</b>"`, 1),
		"capitals":      strings.Replace(goodDescription, `"vocals":"male vocals"`, `"vocals":"Male"`, 1),
		"bpm":           strings.Replace(goodDescription, `"bpm":112`, `"bpm":999`, 1),
		"score":         strings.Replace(goodDescription, `"score":0.52`, `"score":4`, 1),
		"no families":   strings.Replace(goodDescription, `"families":[`, `"families":[],"x":[`, 1),
		"music score":   strings.Replace(goodDescription, `"music":0.91`, `"music":3`, 1),
		"control chars": strings.Replace(goodDescription, `112 BPM.`, `112 BPM.\u0007`, 1),
		"long tags":     strings.Replace(goodDescription, `"tags":"`, `"tags":"`+strings.Repeat("a", 400), 1),
		"not json":      "nope",
	}
	for name, b := range bad {
		body = b
		if _, err := c.Describe(context.Background(), path); err == nil {
			t.Errorf("%s: want an error", name)
		}
	}

	body = strings.Replace(goodDescription, `"bpm":112`, `"bpm":null`, 1)
	if got, err := c.Describe(context.Background(), path); err != nil || got.BPM != nil {
		t.Fatalf("no tempo is fine: got %+v, %v", got, err)
	}

	body = `{"version":2,"is_music":false,"music":0.02,"seconds":61}`
	if got, err := c.Describe(context.Background(), path); err != nil || got.IsMusic {
		t.Fatalf("not music is a fine answer: got %+v, %v", got, err)
	}
}

func TestDescribeDisabled(t *testing.T) {
	if _, err := NewClient("", "s").Describe(context.Background(), "nope"); err == nil {
		t.Fatal("a disabled client must not send")
	}
}
