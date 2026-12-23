// Package captiondb keeps what is said in videos searchable, in a small SQLite
// file on the VPS beside the audio fingerprints. Caption text stays out of
// Supabase, whose free plan has no room for it.
//
// Each passage is stored with its meaning vector squeezed to one byte per
// number, and searches read them from disk, so it needs next to no memory.
package captiondb

import (
	"context"
	"database/sql"
	"fmt"
	"math"
	"slices"
	"strings"

	_ "modernc.org/sqlite"
)

const (
	// A passage scores its likeness in meaning, up to 1, plus this much when it
	// has every word asked for.
	wordsWeight = 0.3
	// Measured on real captions: under minScore the matches were noise, and
	// under minFoundScore they said nothing about the question.
	minScore      = 0.5
	minFoundScore = 0.35
	maxPages      = 256 << 20 / 4096
)

type DB struct{ sql *sql.DB }

type Passage struct {
	Start  int
	Text   string
	Vector []float32
}

// Hit is the best passage of one video.
type Hit struct {
	UniqueID string  `json:"id"`
	Start    int     `json:"at"`
	Text     string  `json:"said"`
	Score    float64 `json:"-"`
	row      int64
}

func Open(path string) (*DB, error) {
	conn, err := sql.Open("sqlite", fmt.Sprintf(
		"file:%s?_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_pragma=busy_timeout(5000)&_pragma=max_page_count(%d)", path, maxPages))
	if err != nil {
		return nil, fmt.Errorf("captiondb: open: %w", err)
	}
	conn.SetMaxOpenConns(2)
	for _, stmt := range []string{
		// source says which captions the passages came from.
		`CREATE TABLE IF NOT EXISTS videos (unique_id TEXT PRIMARY KEY, source TEXT NOT NULL) WITHOUT ROWID`,
		`CREATE VIRTUAL TABLE IF NOT EXISTS passages USING fts5(body, unique_id UNINDEXED, start UNINDEXED, vector UNINDEXED, tokenize='unicode61 remove_diacritics 2')`,
	} {
		if _, err := conn.Exec(stmt); err != nil {
			_ = conn.Close()
			return nil, fmt.Errorf("captiondb: set up: %w", err)
		}
	}
	return &DB{sql: conn}, nil
}

func (d *DB) Close() error { return d.sql.Close() }

// Sources lists the videos it holds and which captions each came from.
func (d *DB) Sources(ctx context.Context) (map[string]string, error) {
	rows, err := d.sql.QueryContext(ctx, `SELECT unique_id, source FROM videos`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var id, source string
		if err := rows.Scan(&id, &source); err != nil {
			return nil, err
		}
		out[id] = source
	}
	return out, rows.Err()
}

// Save replaces a video's passages in one go. None at all records that its
// captions held nothing worth searching.
func (d *DB) Save(ctx context.Context, uniqueID, source string, passages []Passage) error {
	return d.change(ctx, uniqueID, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `INSERT INTO videos (unique_id, source) VALUES (?, ?)`, uniqueID, source); err != nil {
			return err
		}
		for _, p := range passages {
			if _, err := tx.ExecContext(ctx, `INSERT INTO passages (body, unique_id, start, vector) VALUES (?, ?, ?, ?)`,
				p.Text, uniqueID, p.Start, squeeze(p.Vector)); err != nil {
				return err
			}
		}
		return nil
	})
}

// Forget drops a video, which also has its captions read again if it still
// has any.
func (d *DB) Forget(ctx context.Context, uniqueID string) error {
	return d.change(ctx, uniqueID, func(*sql.Tx) error { return nil })
}

// change clears a video and lets then fill it again, both or neither.
func (d *DB) change(ctx context.Context, uniqueID string, then func(*sql.Tx) error) error {
	tx, err := d.sql.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	for _, stmt := range []string{`DELETE FROM videos WHERE unique_id = ?`, `DELETE FROM passages WHERE unique_id = ?`} {
		if _, err := tx.ExecContext(ctx, stmt, uniqueID); err != nil {
			return err
		}
	}
	if err := then(tx); err != nil {
		return err
	}
	return tx.Commit()
}

// Search returns the best passage per video, best video first. Videos in found
// are already results, so theirs only has to touch on the question; up to limit
// others have to match well enough to be results of their own. vector may be
// nil, which leaves the words.
func (d *DB) Search(ctx context.Context, words []string, vector []float32, found []string, limit int) ([]Hit, error) {
	spoken, err := d.withWords(ctx, words)
	if err != nil {
		return nil, err
	}
	rows, err := d.sql.QueryContext(ctx, `SELECT rowid, unique_id, vector FROM passages`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	best := map[string]Hit{}
	for rows.Next() {
		var h Hit
		var squeezed sql.RawBytes
		if err := rows.Scan(&h.row, &h.UniqueID, &squeezed); err != nil {
			return nil, err
		}
		h.Score = likeness(vector, squeezed) + spoken[h.row]
		if old, ok := best[h.UniqueID]; !ok || h.Score > old.Score {
			best[h.UniqueID] = h
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	ranked := make([]Hit, 0, len(best))
	for _, h := range best {
		if h.Score >= minScore || h.Score >= minFoundScore && slices.Contains(found, h.UniqueID) {
			ranked = append(ranked, h)
		}
	}
	slices.SortFunc(ranked, func(a, b Hit) int {
		if a.Score != b.Score {
			if a.Score > b.Score {
				return -1
			}
			return 1
		}
		return strings.Compare(a.UniqueID, b.UniqueID)
	})
	hits := []Hit{}
	for _, h := range ranked {
		if !slices.Contains(found, h.UniqueID) {
			if limit <= 0 {
				continue
			}
			limit--
		}
		if err := d.sql.QueryRowContext(ctx, `SELECT start, body FROM passages WHERE rowid = ?`, h.row).Scan(&h.Start, &h.Text); err != nil {
			return nil, err
		}
		hits = append(hits, h)
	}
	return hits, nil
}

// withWords scores the passages that hold some of the words.
func (d *DB) withWords(ctx context.Context, words []string) (map[int64]float64, error) {
	out := map[int64]float64{}
	for _, w := range words {
		// Quoted, so nothing in a word can act as a search operator.
		rows, err := d.sql.QueryContext(ctx, `SELECT rowid FROM passages WHERE passages MATCH ?`, `"`+strings.ReplaceAll(w, `"`, `""`)+`"`)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id int64
			if err := rows.Scan(&id); err != nil {
				_ = rows.Close()
				return nil, err
			}
			out[id] += wordsWeight / float64(len(words))
		}
		if err := rows.Close(); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// squeeze keeps a vector's direction, which is all likeness looks at.
func squeeze(v []float32) []byte {
	var top float64
	for _, x := range v {
		top = max(top, math.Abs(float64(x)))
	}
	out := make([]byte, len(v))
	if top == 0 {
		return out
	}
	for i, x := range v {
		out[i] = byte(int8(math.Round(float64(x) / top * 127)))
	}
	return out
}

// likeness is the cosine between a vector and a squeezed one.
func likeness(v []float32, squeezed []byte) float64 {
	if len(v) == 0 || len(v) != len(squeezed) {
		return 0
	}
	var dot, a, b float64
	for i, x := range v {
		y := float64(int8(squeezed[i]))
		dot += float64(x) * y
		a += float64(x) * float64(x)
		b += y * y
	}
	if a == 0 || b == 0 {
		return 0
	}
	return dot / math.Sqrt(a*b)
}
