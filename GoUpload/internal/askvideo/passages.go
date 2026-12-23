package askvideo

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"goupload/lib/captiondb"
	"goupload/lib/logger"
	"goupload/lib/r2"

	"github.com/gofiber/fiber/v2"
)

// Captions live in storage, where no search can see them. IndexCaptions reads
// them, cuts them into passages and keeps those in a small file on this server
// (lib/captiondb); the app asks /internal/ask/captions which ones fit a
// question. New uploads, edited captions and videos from before this existed
// all go the same way: whatever the file hasn't got yet is read.
const (
	// The model reads about 128 tokens, so longer passages would go in cut off.
	passageSecs     = 30
	passageChars    = 420
	minPassageRunes = 12
	maxPassages     = 300
	embedAtOnce     = 16
	listPage        = 50
	indexEvery      = time.Hour

	maxBySpeech     = 6
	maxSpokenWords  = 8
	maxSpokenWord   = 40
	spokenTimeout   = 5 * time.Second
	searchableFiles = "visibility=eq.public&is_public=eq.true&is_adult=eq.false&visibility_locked=eq.false" +
		"&upload_status=in.(complete,completed)&or=(moderation_flag.is.null,moderation_flag.eq.adult,moderation_reviewed_at.not.is.null)"
)

// Unhurried, so searches and uploads never wait behind it.
var indexPause = 2 * time.Second

// soundTagPattern matches captions that aren't speech, like [Music].
var soundTagPattern = regexp.MustCompile(`\[[^\]]*\]|[♪♫]`)

// Embedder turns texts into meaning vectors; *embed.Client is the real one.
type Embedder interface {
	Embed(ctx context.Context, texts []string, kind string) ([][]float32, error)
}

type captionRow struct {
	UniqueID string          `json:"unique_id"`
	Captions json.RawMessage `json:"captions"`
}

// IndexCaptions runs until ctx ends. Nothing depends on it: while it can't
// work, Ask goes by titles and descriptions.
func IndexCaptions(ctx context.Context, log *logger.Logger, cfg Config) {
	src := newSource(cfg.SupabaseURL, cfg.SupabaseKey, cfg.R2)
	if !src.configured() || src.r2 == nil || cfg.Embed == nil || cfg.Captions == nil {
		return
	}
	for {
		saved, err := src.indexCaptions(ctx, cfg.Captions, cfg.Embed)
		if saved > 0 {
			log.Infof("caption search: read %d videos", saved)
		}
		if err != nil {
			log.Errorf("caption search: %s", err.Error())
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(indexEvery):
		}
	}
}

// indexCaptions brings the store in line with the public videos and says how
// many it read. One that fails is left for the next round without holding up
// the rest.
func (s *source) indexCaptions(ctx context.Context, store *captiondb.DB, embed Embedder) (saved int, err error) {
	defer func() {
		if p := recover(); p != nil {
			err = fmt.Errorf("panic: %v", p)
		}
	}()
	have, err := store.Sources(ctx)
	if err != nil {
		return 0, err
	}
	var todo []captionRow
	for offset := 0; ; offset += listPage {
		var rows []captionRow
		q := searchableFiles + "&captions=neq." + url.QueryEscape("[]") +
			"&select=unique_id,captions&order=id&limit=" + strconv.Itoa(listPage) + "&offset=" + strconv.Itoa(offset)
		if err := s.rest(ctx, "files", q, &rows); err != nil {
			return 0, err
		}
		for _, row := range rows {
			if have[row.UniqueID] != hashParts(string(row.Captions)) {
				todo = append(todo, row)
			}
			delete(have, row.UniqueID)
		}
		if len(rows) < listPage {
			break
		}
	}
	// Whatever is left is no longer public, or gone.
	for id := range have {
		if err := store.Forget(ctx, id); err != nil {
			return 0, err
		}
	}
	for _, row := range todo {
		if e := s.indexVideo(ctx, row, store, embed); e != nil {
			err = fmt.Errorf("video %s: %w", row.UniqueID, e)
		} else {
			saved++
		}
		select {
		case <-ctx.Done():
			return saved, ctx.Err()
		case <-time.After(indexPause):
		}
	}
	return saved, err
}

func (s *source) indexVideo(ctx context.Context, row captionRow, store *captiondb.DB, embed Embedder) error {
	var passages []captiondb.Passage
	if key := pickCaption(row.UniqueID, captionEntries(row.Captions)); key != "" {
		data, err := s.r2.GetObject(ctx, key, vttReadCap)
		// A file that is gone or far too big won't get better by trying again.
		if err != nil && !errors.Is(err, r2.ErrNotFound) && !errors.Is(err, r2.ErrTooLarge) {
			return err
		}
		passages = captionPassages(data)
	}
	for at := 0; at < len(passages); at += embedAtOnce {
		part := passages[at:min(at+embedAtOnce, len(passages))]
		texts := make([]string, len(part))
		for i, p := range part {
			texts[i] = p.Text
		}
		vecs, err := embed.Embed(ctx, texts, "passage")
		if err != nil {
			return err
		}
		if len(vecs) != len(part) {
			return errors.New("embedding helper gave no vectors")
		}
		for i, v := range vecs {
			part[i].Vector = v
		}
	}
	return store.Save(ctx, row.UniqueID, hashParts(string(row.Captions)), passages)
}

// captionPassages leaves out sound tags and stretches with next to no speech.
func captionPassages(vtt []byte) []captiondb.Passage {
	var out []captiondb.Passage
	eachStretch(vtt, passageSecs, passageChars, func(start float64, text string) bool {
		text = strings.Join(strings.Fields(soundTagPattern.ReplaceAllString(text, " ")), " ")
		if utf8.RuneCountInString(text) >= minPassageRunes {
			out = append(out, captiondb.Passage{Start: int(start), Text: truncateRunes(text, 2*passageChars)})
		}
		return len(out) < maxPassages
	})
	return out
}

type spokenBody struct {
	// Question is searched by meaning, Words are its telling words.
	Question string   `json:"question"`
	Words    []string `json:"words"`
	// Found are the videos the normal search returned.
	Found []string `json:"found"`
}

func parseSpokenBody(raw []byte) (spokenBody, bool) {
	var body spokenBody
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if dec.Decode(&body) != nil || !validText(body.Question, maxQuestionRunes) ||
		len(body.Words) > maxSpokenWords || len(body.Found) > 2*maxSearchResults {
		return spokenBody{}, false
	}
	for _, w := range body.Words {
		if !validText(w, maxSpokenWord) {
			return spokenBody{}, false
		}
	}
	for _, id := range body.Found {
		if !uniqueIDPattern.MatchString(id) {
			return spokenBody{}, false
		}
	}
	return body, true
}

// registerSpoken answers with what is said in videos. The store can be an hour
// behind, so the app checks that each video is still public before using it.
func (d *desk) registerSpoken(app *fiber.App) {
	app.Post("/internal/ask/captions", func(c *fiber.Ctx) error {
		if ok, err := d.check(c, d.cfg.Captions != nil && d.cfg.Embed != nil, maxBodyBytes); !ok {
			return err
		}
		body, ok := parseSpokenBody(c.Body())
		if !ok {
			return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "invalid_request"})
		}
		ctx, cancel := context.WithTimeout(c.UserContext(), spokenTimeout)
		defer cancel()
		// Without a vector the words still find something.
		var vector []float32
		if vecs, err := d.cfg.Embed.Embed(ctx, []string{body.Question}, "query"); err == nil && len(vecs) == 1 {
			vector = vecs[0]
		}
		hits, err := d.cfg.Captions.Search(ctx, body.Words, vector, body.Found, maxBySpeech)
		if err != nil {
			if d.log != nil {
				d.log.Errorf("ask: caption search failed: %s", err.Error())
			}
			return c.Status(http.StatusServiceUnavailable).JSON(fiber.Map{"error": "unavailable"})
		}
		return c.JSON(fiber.Map{"videos": hits})
	})
}
