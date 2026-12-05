package stems

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"unicode"
)

// Description is what the sidecar heard in a track: its genre families and,
// when it can tell, a subgenre, plus voice, instruments, mood and tempo, and a
// style line and a sentence built from those. IsMusic false means there was
// no musical style to describe, and nothing else is filled in.
type Description struct {
	Version     int      `json:"version"`
	IsMusic     bool     `json:"is_music"`
	Music       float64  `json:"music"`
	Families    []Scored `json:"families"`
	Genres      []Genre  `json:"genres"`
	Moods       []Scored `json:"moods"`
	Instruments []string `json:"instruments"`
	Vocals      string   `json:"vocals"`
	BPM         *int     `json:"bpm"`
	Seconds     float64  `json:"seconds"`
	Tags        string   `json:"tags"`
	Description string   `json:"description"`
}

type Scored struct {
	Name  string  `json:"name"`
	Score float64 `json:"score"`
}

type Genre struct {
	Name   string  `json:"name"`
	Family string  `json:"family"`
	Score  float64 `json:"score"`
}

const maxDescribeBytes = 16 << 10

var labelRe = regexp.MustCompile(`^[a-z0-9&' -]{1,40}$`)

// Describe sends the FLAC file at path to the sidecar's /describe and returns
// its answer, already checked.
func (c *Client) Describe(ctx context.Context, path string) (*Description, error) {
	if !c.Enabled() || c.describeURL == "" {
		return nil, errors.New("stems api disabled")
	}
	raw, err := c.post(ctx, c.describeURL, path, maxDescribeBytes)
	if err != nil {
		return nil, err
	}
	var out Description
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("describe answer: %w", err)
	}
	if err := out.Check(); err != nil {
		return nil, fmt.Errorf("describe answer: %w", err)
	}
	return &out, nil
}

// Check holds the answer to the shape the app stores, so nothing odd is
// passed along even if the sidecar were to misbehave.
func (d *Description) Check() error {
	if d.Version != 2 {
		return fmt.Errorf("version %d", d.Version)
	}
	if !isScore(d.Music) || math.IsNaN(d.Seconds) || d.Seconds < 0 || d.Seconds > 7200 {
		return errors.New("bad music score or length")
	}
	if !d.IsMusic {
		return nil
	}
	if len(d.Genres) > 2 || len(d.Families) < 1 || len(d.Families) > 3 {
		return errors.New("genre count")
	}
	if len(d.Moods) > 2 || len(d.Instruments) > 3 {
		return errors.New("mood or instrument count")
	}
	for _, g := range d.Genres {
		if !labelRe.MatchString(g.Name) || !labelRe.MatchString(g.Family) || !isScore(g.Score) {
			return errors.New("bad genre")
		}
	}
	for _, s := range append(append([]Scored{}, d.Families...), d.Moods...) {
		if !labelRe.MatchString(s.Name) || !isScore(s.Score) {
			return errors.New("bad family or mood")
		}
	}
	for _, name := range append([]string{d.Vocals}, d.Instruments...) {
		if !labelRe.MatchString(name) {
			return errors.New("bad instrument or vocals")
		}
	}
	if d.BPM != nil && (*d.BPM < 40 || *d.BPM > 250) {
		return errors.New("bpm out of range")
	}
	if !isLine(d.Tags) || !isLine(d.Description) {
		return errors.New("bad text")
	}
	return nil
}

func isScore(v float64) bool {
	return !math.IsNaN(v) && v >= 0 && v <= 1
}

func isLine(s string) bool {
	if s == "" || len(s) > 300 {
		return false
	}
	for _, r := range s {
		if r > unicode.MaxASCII || unicode.IsControl(r) {
			return false
		}
	}
	return true
}
