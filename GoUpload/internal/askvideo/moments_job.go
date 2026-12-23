package askvideo

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"goupload/lib/logger"
)

const (
	momentsPerDay = 25
	momentsQueue  = 50
	// One video each round, and a longer rest when there is nothing to do or
	// something is wrong.
	momentsEvery = 10 * time.Minute
	momentsRest  = time.Hour
	momentsLimit = 3 * time.Minute
	// How long to leave a video that failed.
	momentsRetry = 24 * time.Hour
)

type momentJob struct {
	FileID   string `json:"file_id"`
	UniqueID string `json:"unique_id"`
	Source   string `json:"source"`
}

// FindMoments picks key moments for one video at a time until ctx ends. It is
// the least urgent thing here, so it sits a round out while busy says the
// server has work, or while viewers are using the model.
func FindMoments(ctx context.Context, log *logger.Logger, cfg Config, busy func() bool) {
	src := newSource(cfg.SupabaseURL, cfg.SupabaseKey, cfg.R2)
	if !src.configured() || src.r2 == nil || cfg.Model == nil {
		return
	}
	failed := make(map[string]time.Time)
	wait := momentsEvery
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
		wait = momentsEvery
		if quota, ok := cfg.Model.(interface{ spare() bool }); busy() || (ok && !quota.spare()) {
			continue
		}
		note, err := src.nextMoments(ctx, cfg.Model, failed)
		switch {
		case err != nil:
			log.Errorf("key moments: %s", err.Error())
			wait = momentsRest
		case note == "":
			wait = momentsRest
		default:
			log.Infof("key moments: %s", note)
		}
	}
}

// nextMoments does the first video in the queue that hasn't failed lately. An
// empty note means there was none.
func (s *source) nextMoments(ctx context.Context, model Model, failed map[string]time.Time) (note string, err error) {
	defer func() {
		if p := recover(); p != nil {
			err = fmt.Errorf("panic: %v", p)
		}
	}()
	ctx, cancel := context.WithTimeout(ctx, momentsLimit)
	defer cancel()

	var queue []momentJob
	if err := s.call(ctx, "get_key_moment_queue", map[string]any{"p_per_day": momentsPerDay, "p_limit": momentsQueue}, &queue); err != nil {
		return "", err
	}
	for id, at := range failed {
		if time.Since(at) > momentsRetry {
			delete(failed, id)
		}
	}
	for _, job := range queue {
		if _, skip := failed[job.UniqueID]; skip {
			continue
		}
		// Counts as failed until it is saved, so a panic can't loop on it.
		failed[job.UniqueID] = time.Now()
		found, err := s.findMoments(ctx, model, job.UniqueID)
		if errors.Is(err, errNotAvailable) {
			continue
		}
		if err != nil {
			return "", fmt.Errorf("video %s: %w", job.UniqueID, err)
		}
		var saved bool
		if err := s.call(ctx, "save_key_moments", map[string]any{"p_file_id": job.FileID, "p_moments": found, "p_source": job.Source}, &saved); err != nil {
			return "", fmt.Errorf("video %s: %w", job.UniqueID, err)
		}
		delete(failed, job.UniqueID)
		return fmt.Sprintf("video %s got %d", job.UniqueID, len(found)), nil
	}
	return "", nil
}

func (s *source) findMoments(ctx context.Context, model Model, uniqueID string) ([]moment, error) {
	c, err := s.momentClues(ctx, uniqueID)
	if err != nil {
		return nil, err
	}
	if len(c.candidates) < minMoments {
		return []moment{}, nil
	}
	reply, err := complete(ctx, model, momentMessages(c), maxMomentTokens)
	if err != nil {
		return nil, err
	}
	return parseMoments(reply, c.candidates), nil
}

func (s *source) call(ctx context.Context, function string, args map[string]any, out any) error {
	body, err := json.Marshal(args)
	if err != nil {
		return err
	}
	return s.do(ctx, http.MethodPost, "/rest/v1/rpc/"+function, body, out)
}
