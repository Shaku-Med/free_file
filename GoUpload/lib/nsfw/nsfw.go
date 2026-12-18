package nsfw

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

type VisionLabel struct {
	Name  string  `json:"name"`
	Score float64 `json:"score"`
}

type SafeSearch struct {
	Adult    string `json:"adult"`
	Violence string `json:"violence"`
	Racy     string `json:"racy"`
	Spoof    string `json:"spoof"`
	Medical  string `json:"medical"`
}

type Result struct {
	IsNSFW bool `json:"isNSFW"`
	// Category says WHICH kind of problem, which decides how the file is
	// handled downstream: "adult" is forced unlisted, "harmful" (gore,
	// violence, graphic medical) is forced private until a human clears it.
	// Empty means clean. A bare IsNSFW bool cannot express that difference.
	Category    string        `json:"category"`
	FlagReason  string        `json:"flagReason"`
	Description string        `json:"description"`
	SafeSearch  *SafeSearch   `json:"safeSearch"`
	Labels      []VisionLabel `json:"labels"`
	// VLM-suggested canonical categories/tags (optional, set by NSFWAPI captioner)
	SuggestedCategories []string `json:"suggestedCategories,omitempty"`
	SuggestedTags       []string `json:"suggestedTags,omitempty"`
	// GoreCheck is the vision model's look at a harmful verdict, set by
	// CheckGore: "confirmed" means graphic gore and the upload is refused;
	// "not confirmed" and "unavailable" leave it private for a person to review.
	GoreCheck string `json:"-"`
	// SecondOpinion is the vision model's look at an adult verdict, set by
	// CheckExplicit: "confirmed" keeps the flag, "cleared" drops it, and
	// "unavailable" keeps it because no clear answer came back.
	SecondOpinion string `json:"-"`

	// harmfulImages are the images behind a harmful verdict, for CheckGore.
	harmfulImages [][]byte
	// adultImages are the images behind an adult verdict, for CheckExplicit.
	adultImages [][]byte
}

// IsHarmful reports a gore, violence or graphic medical verdict.
func (r *Result) IsHarmful() bool {
	return r != nil && r.Category == "harmful"
}

// GoreConfirmed reports a harmful verdict the vision model saw as graphic gore.
func (r *Result) GoreConfirmed() bool {
	return r.IsHarmful() && r.GoreCheck == "confirmed"
}

// worseCategory ranks harmful above adult above clean.
func worseCategory(a, b string) string {
	rank := func(c string) int {
		switch c {
		case "harmful":
			return 2
		case "adult":
			return 1
		default:
			return 0
		}
	}
	if rank(b) > rank(a) {
		return b
	}
	return a
}

type Detector struct {
	apiURL    string
	apiSecret string
	client    *http.Client
}

func NewDetector(apiURL, apiSecret string) *Detector {
	if apiURL == "" {
		apiURL = "http://localhost:3004/api/nsfw/detect"
	}
	return &Detector{
		apiURL:    apiURL,
		apiSecret: apiSecret,
		client:    &http.Client{Timeout: 60 * time.Second},
	}
}

func (d *Detector) Detect(imageData []byte) (Result, error) {
	res, err := d.detect(imageData, false, false)
	if err == nil {
		switch res.Category {
		case "harmful":
			res.harmfulImages = [][]byte{imageData}
		case "adult":
			res.adultImages = [][]byte{imageData}
		}
	}
	return res, err
}

// maxVerdictImages caps the images sent for a gore or explicit check; the
// routes take 3.
const maxVerdictImages = 3

// CheckGore asks the vision model whether a harmful verdict is graphic gore
// and records the answer on res.GoreCheck. Only a clear yes refuses the
// upload, since SafeSearch's violence score also fires on fights and games.
func (d *Detector) CheckGore(res *Result) {
	if !res.IsHarmful() || len(res.harmfulImages) == 0 {
		return
	}
	gore, err := d.askVerdict(res.harmfulImages, "gore")
	switch {
	case err != nil:
		res.GoreCheck = "unavailable"
	case gore:
		res.GoreCheck = "confirmed"
	default:
		res.GoreCheck = "not confirmed"
	}
}

// CheckExplicit asks the vision model whether an adult verdict really shows
// nudity or sex and records the answer on res.SecondOpinion. SafeSearch on
// its own over-calls adult on swimwear, underwear, dancing, bare male chests
// and stage lighting, and almost every appeal against it was upheld. Only a
// clear no clears the flag; any failure leaves it standing.
func (d *Detector) CheckExplicit(res *Result) {
	if res == nil || res.Category != "adult" || len(res.adultImages) == 0 {
		return
	}
	explicit, err := d.askVerdict(res.adultImages, "explicit")
	switch {
	case err != nil:
		res.SecondOpinion = "unavailable"
	case explicit:
		res.SecondOpinion = "confirmed"
	default:
		res.SecondOpinion = "cleared"
		res.IsNSFW = false
		res.Category = ""
		res.FlagReason = ""
	}
}

// askVerdict posts images to NSFWAPI's /gore or /confirm route and reads the
// {"<key>": bool} answer. An error means no clear answer.
func (d *Detector) askVerdict(images [][]byte, key string) (bool, error) {
	route := map[string]string{"gore": "/gore", "explicit": "/confirm"}[key]
	if route == "" {
		return false, fmt.Errorf("unknown verdict %q", key)
	}
	if d.apiURL == "" || d.apiURL == "disabled" {
		return false, fmt.Errorf("vision API disabled")
	}
	if len(images) > maxVerdictImages {
		images = images[:maxVerdictImages]
	}
	enc := make([]string, len(images))
	for i, img := range images {
		enc[i] = base64.StdEncoding.EncodeToString(img)
	}
	body, err := json.Marshal(map[string][]string{"images": enc})
	if err != nil {
		return false, err
	}
	req, err := http.NewRequest("POST", strings.TrimSuffix(d.apiURL, "/detect")+route, bytes.NewReader(body))
	if err != nil {
		return false, err
	}
	req.Header.Set("Content-Type", "application/json")
	if d.apiSecret != "" {
		req.Header.Set("X-Webhook-Secret", d.apiSecret)
	}
	resp, err := d.client.Do(req)
	if err != nil {
		return false, fmt.Errorf("%s check request failed: %w", key, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if err != nil {
		return false, err
	}
	if resp.StatusCode != http.StatusOK {
		return false, fmt.Errorf("%s check returned HTTP %d", key, resp.StatusCode)
	}
	var out map[string]*bool
	if err := json.Unmarshal(raw, &out); err != nil || out[key] == nil {
		return false, fmt.Errorf("%s check gave no answer", key)
	}
	return *out[key], nil
}

// DetectGate runs the cheap adult gate: SafeSearch only (one Vision unit, no
// labels or caption). Catches explicit adult/violence; racy-with-context and
// tagging are left to the full grid pass. Used for the many sampled frames.
func (d *Detector) DetectGate(imageData []byte) (Result, error) {
	return d.detect(imageData, false, true)
}

// DetectGrid scans a thumbnail-grid-style frame sheet. The isGrid flag lets the
// vision API caption it as "frames sampled across a video" instead of a single
// photo.
func (d *Detector) DetectGrid(imageData []byte) (Result, error) {
	return d.detect(imageData, true, false)
}

func (d *Detector) detect(imageData []byte, isGrid, gateOnly bool) (Result, error) {
	if d.apiURL == "" || d.apiURL == "disabled" {
		return Result{IsNSFW: false}, nil
	}

	payload := struct {
		Image    string `json:"image"`
		IsGrid   bool   `json:"isGrid,omitempty"`
		GateOnly bool   `json:"gateOnly,omitempty"`
	}{
		Image:    base64.StdEncoding.EncodeToString(imageData),
		IsGrid:   isGrid,
		GateOnly: gateOnly,
	}

	jsonBody, err := json.Marshal(payload)
	if err != nil {
		return Result{}, err
	}

	req, err := http.NewRequest("POST", d.apiURL, bytes.NewReader(jsonBody))
	if err != nil {
		return Result{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	if d.apiSecret != "" {
		req.Header.Set("X-Webhook-Secret", d.apiSecret)
	}

	resp, err := d.client.Do(req)
	if err != nil {
		return Result{}, fmt.Errorf("vision API request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		return Result{}, fmt.Errorf("vision API returned HTTP %d: %s", resp.StatusCode, string(body[:min(len(body), 300)]))
	}

	// Cap the response body: a misconfigured/compromised vision API shouldn't be
	// able to OOM the worker. The JSON verdict is tiny; 1 MiB is generous.
	respBody, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return Result{}, err
	}

	var result Result
	if err := json.Unmarshal(respBody, &result); err != nil {
		return Result{}, err
	}
	return result, nil
}

func (d *Detector) DetectBatch(images [][]byte) (bool, *Result, error) {
	return d.DetectBatchWithGrid(nil, images)
}

// DetectBatchWithGrid scans sampled frames plus an optional thumbnail_preview
// grid (every frame of the video in one image). The grid result is merged
// FIRST so its caption/suggestions describe the whole video, while full-size
// frames keep adult detection sharp on small grid cells.
func (d *Detector) DetectBatchWithGrid(grid []byte, frames [][]byte) (bool, *Result, error) {
	total := len(frames)
	if len(grid) > 0 {
		total++
	}
	if total == 0 {
		return false, nil, nil
	}

	if d.apiURL == "" || d.apiURL == "disabled" {
		return false, nil, nil
	}

	type batchResult struct {
		result Result
		err    error
	}

	var wg sync.WaitGroup
	// Slot 0 is reserved for the grid so merge order is deterministic.
	results := make([]batchResult, total)
	offset := 0

	if len(grid) > 0 {
		offset = 1
		wg.Add(1)
		go func() {
			defer wg.Done()
			res, err := d.DetectGrid(grid)
			results[0] = batchResult{result: res, err: err}
		}()
	}

	for i, img := range frames {
		wg.Add(1)
		go func(idx int, data []byte) {
			defer wg.Done()
			// Frames use the cheap gate (SafeSearch only); the grid pass above
			// carries the labels + caption for racy context and tagging.
			res, err := d.DetectGate(data)
			results[idx] = batchResult{result: res, err: err}
		}(offset+i, img)
	}

	wg.Wait()

	isAdult := false
	var ok []*Result
	var harmfulFrames, harmfulGrid, adultFrames, adultGrid [][]byte
	errCount := 0

	for i := range results {
		if results[i].err != nil {
			errCount++
			continue
		}
		ok = append(ok, &results[i].result)
		if results[i].result.IsNSFW {
			isAdult = true
		}
		var img []byte
		if i < offset {
			img = grid
		} else {
			img = frames[i-offset]
		}
		switch results[i].result.Category {
		case "harmful":
			if i < offset {
				harmfulGrid = append(harmfulGrid, img)
			} else {
				harmfulFrames = append(harmfulFrames, img)
			}
		case "adult":
			if i < offset {
				adultGrid = append(adultGrid, img)
			} else {
				adultFrames = append(adultFrames, img)
			}
		}
	}

	if errCount == total {
		return false, nil, fmt.Errorf("all detections failed")
	}

	merged := MergeResults(ok)
	// Full size frames first: the grid's cells are small for these questions.
	switch merged.Category {
	case "harmful":
		merged.harmfulImages = append(harmfulFrames, harmfulGrid...)
	case "adult":
		merged.adultImages = append(adultFrames, adultGrid...)
	}
	return isAdult, merged, nil
}

// safeSearchRank orders Vision SafeSearch likelihoods so we can keep the
// worst-case verdict across frames.
func safeSearchRank(v string) int {
	switch v {
	case "VERY_UNLIKELY":
		return 1
	case "UNLIKELY":
		return 2
	case "POSSIBLE":
		return 3
	case "LIKELY":
		return 4
	case "VERY_LIKELY":
		return 5
	default:
		return 0
	}
}

func worseLikelihood(a, b string) string {
	if safeSearchRank(b) > safeSearchRank(a) {
		return b
	}
	return a
}

func appendUnique(dst []string, seen map[string]bool, items []string) []string {
	for _, it := range items {
		key := strings.ToLower(strings.TrimSpace(it))
		if key == "" || seen[key] {
			continue
		}
		seen[key] = true
		dst = append(dst, it)
	}
	return dst
}

// MergeResults combines per-image verdicts into one Result: labels are
// unioned keeping the max score, SafeSearch keeps the worst likelihood per
// field, and description/suggestions prefer the FIRST result (callers put
// the grid first  it sees the whole video).
func MergeResults(results []*Result) *Result {
	if len(results) == 0 {
		return nil
	}

	merged := &Result{}
	labelScore := map[string]float64{}
	labelName := map[string]string{}
	var labelOrder []string
	catSeen := map[string]bool{}
	tagSeen := map[string]bool{}

	for _, r := range results {
		if r == nil {
			continue
		}
		if r.IsNSFW {
			merged.IsNSFW = true
		}
		// Worst category across the sampled frames wins. One gory frame in an
		// otherwise tame video still makes the whole file harmful. The reason
		// follows it, so a harmful verdict isn't explained by an earlier "racy".
		if r.FlagReason != "" && (merged.FlagReason == "" || worseCategory(merged.Category, r.Category) != merged.Category) {
			merged.FlagReason = r.FlagReason
		}
		merged.Category = worseCategory(merged.Category, r.Category)
		if merged.Description == "" && r.Description != "" {
			merged.Description = r.Description
		}
		if r.SafeSearch != nil {
			if merged.SafeSearch == nil {
				ss := *r.SafeSearch
				merged.SafeSearch = &ss
			} else {
				merged.SafeSearch.Adult = worseLikelihood(merged.SafeSearch.Adult, r.SafeSearch.Adult)
				merged.SafeSearch.Violence = worseLikelihood(merged.SafeSearch.Violence, r.SafeSearch.Violence)
				merged.SafeSearch.Racy = worseLikelihood(merged.SafeSearch.Racy, r.SafeSearch.Racy)
				merged.SafeSearch.Spoof = worseLikelihood(merged.SafeSearch.Spoof, r.SafeSearch.Spoof)
				merged.SafeSearch.Medical = worseLikelihood(merged.SafeSearch.Medical, r.SafeSearch.Medical)
			}
		}
		for _, l := range r.Labels {
			key := strings.ToLower(strings.TrimSpace(l.Name))
			if key == "" {
				continue
			}
			if _, exists := labelScore[key]; !exists {
				labelOrder = append(labelOrder, key)
				labelName[key] = l.Name
			}
			if l.Score > labelScore[key] {
				labelScore[key] = l.Score
			}
		}
		merged.SuggestedCategories = appendUnique(merged.SuggestedCategories, catSeen, r.SuggestedCategories)
		merged.SuggestedTags = appendUnique(merged.SuggestedTags, tagSeen, r.SuggestedTags)
	}

	for _, key := range labelOrder {
		merged.Labels = append(merged.Labels, VisionLabel{Name: labelName[key], Score: labelScore[key]})
	}

	return merged
}
