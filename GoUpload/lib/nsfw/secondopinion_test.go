package nsfw

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
)

// fakeAPI stands in for NSFWAPI: /detect calls frames named "adult" or "gory"
// that, everything else clean; /confirm answers with confirmStatus/explicit
// and records the frames it was sent.
type fakeAPI struct {
	mu            sync.Mutex
	confirmStatus int
	explicit      bool
	confirmed     [][]string
}

func (f *fakeAPI) server(t *testing.T) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/api/nsfw/detect", func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Image string }
		_ = json.NewDecoder(r.Body).Decode(&body)
		img, _ := base64.StdEncoding.DecodeString(body.Image)
		res := Result{SafeSearch: &SafeSearch{Adult: "UNLIKELY"}}
		switch string(img) {
		case "adult":
			res = Result{IsNSFW: true, Category: "adult", FlagReason: "adult content", SafeSearch: &SafeSearch{Adult: "VERY_LIKELY"}}
		case "gory":
			res = Result{IsNSFW: true, Category: "harmful", FlagReason: "violent content", SafeSearch: &SafeSearch{Violence: "LIKELY"}}
		}
		_ = json.NewEncoder(w).Encode(res)
	})
	mux.HandleFunc("/api/nsfw/confirm", func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Images []string }
		_ = json.NewDecoder(r.Body).Decode(&body)
		var names []string
		for _, b := range body.Images {
			img, _ := base64.StdEncoding.DecodeString(b)
			names = append(names, string(img))
		}
		f.mu.Lock()
		f.confirmed = append(f.confirmed, names)
		f.mu.Unlock()
		if f.confirmStatus != http.StatusOK {
			w.WriteHeader(f.confirmStatus)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]bool{"explicit": f.explicit})
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func frames(names ...string) [][]byte {
	out := make([][]byte, len(names))
	for i, n := range names {
		out[i] = []byte(n)
	}
	return out
}

func TestSecondOpinionClearsAFalseAdultFlag(t *testing.T) {
	f := &fakeAPI{confirmStatus: http.StatusOK, explicit: false}
	d := NewDetector(f.server(t).URL+"/api/nsfw/detect", "")
	_, res, err := d.DetectBatchWithGrid(nil, frames("clean", "adult", "clean"))
	if err != nil {
		t.Fatal(err)
	}
	d.CheckExplicit(res)
	if res.IsNSFW || res.Category != "" || res.FlagReason != "" || res.SecondOpinion != "cleared" {
		t.Fatalf("a clear no should clear the flag: %+v", res)
	}
	if res.SafeSearch == nil || res.SafeSearch.Adult != "VERY_LIKELY" {
		t.Fatalf("SafeSearch's own scores should be kept for the record: %+v", res.SafeSearch)
	}
	if len(f.confirmed) != 1 || len(f.confirmed[0]) != 1 || f.confirmed[0][0] != "adult" {
		t.Fatalf("only the flagged frame should be sent: %v", f.confirmed)
	}
}

func TestSecondOpinionKeepsAConfirmedFlag(t *testing.T) {
	f := &fakeAPI{confirmStatus: http.StatusOK, explicit: true}
	d := NewDetector(f.server(t).URL+"/api/nsfw/detect", "")
	_, res, err := d.DetectBatchWithGrid([]byte("adult"), frames("adult", "adult", "adult", "adult"))
	if err != nil {
		t.Fatal(err)
	}
	d.CheckExplicit(res)
	if !res.IsNSFW || res.Category != "adult" || res.SecondOpinion != "confirmed" {
		t.Fatalf("a yes should keep the flag: %+v", res)
	}
	if got := len(f.confirmed[0]); got != maxVerdictImages {
		t.Fatalf("sent %d frames, want %d", got, maxVerdictImages)
	}
}

func TestSecondOpinionFailingKeepsTheFlag(t *testing.T) {
	f := &fakeAPI{confirmStatus: http.StatusBadGateway}
	d := NewDetector(f.server(t).URL+"/api/nsfw/detect", "")
	_, res, err := d.DetectBatchWithGrid(nil, frames("adult"))
	if err != nil {
		t.Fatal(err)
	}
	d.CheckExplicit(res)
	if !res.IsNSFW || res.Category != "adult" || res.SecondOpinion != "unavailable" {
		t.Fatalf("no answer must never clear a flag: %+v", res)
	}
}

func TestSecondOpinionLeavesHarmfulAlone(t *testing.T) {
	f := &fakeAPI{confirmStatus: http.StatusOK, explicit: false}
	d := NewDetector(f.server(t).URL+"/api/nsfw/detect", "")
	_, res, err := d.DetectBatchWithGrid(nil, frames("gory", "adult"))
	if err != nil {
		t.Fatal(err)
	}
	d.CheckExplicit(res)
	if res.Category != "harmful" || res.SecondOpinion != "" || len(f.confirmed) != 0 {
		t.Fatalf("harmful must not be second guessed: res=%+v confirmed=%v", res, f.confirmed)
	}
}

func TestSecondOpinionOnASinglePhoto(t *testing.T) {
	f := &fakeAPI{confirmStatus: http.StatusOK, explicit: false}
	d := NewDetector(f.server(t).URL+"/api/nsfw/detect", "")
	res, err := d.Detect([]byte("adult"))
	if err != nil {
		t.Fatal(err)
	}
	d.CheckExplicit(&res)
	if res.IsNSFW || res.SecondOpinion != "cleared" {
		t.Fatalf("photo uploads get the same check: %+v", res)
	}
}

// Profile pictures, comment images and thumbnails call Detect or DetectBatch
// and answer the user right away, so detection alone must never wait on the
// vision model or change its verdict.
func TestDetectionAloneNeverAsksForASecondOpinion(t *testing.T) {
	f := &fakeAPI{confirmStatus: http.StatusOK, explicit: false}
	d := NewDetector(f.server(t).URL+"/api/nsfw/detect", "")
	res, err := d.Detect([]byte("adult"))
	if err != nil {
		t.Fatal(err)
	}
	anyNSFW, merged, err := d.DetectBatch(frames("adult", "clean"))
	if err != nil {
		t.Fatal(err)
	}
	if !res.IsNSFW || !anyNSFW || merged.Category != "adult" || len(f.confirmed) != 0 {
		t.Fatalf("detection changed without CheckExplicit: photo=%+v batch=%v %+v confirmed=%v", res, anyNSFW, merged, f.confirmed)
	}
}
