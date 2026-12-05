package webhook

import (
	"context"
	"errors"

	"goupload/lib/stems"
)

// MusicTags tells the app what an upload's music sounds like.
type MusicTags struct {
	UploadID string             `json:"upload_id"`
	UserID   string             `json:"user_id"`
	Music    *stems.Description `json:"music"`
}

// ErrMusicTagsRejected means the app refused the tags for good: the upload is
// gone, failed, or belongs to someone else.
var ErrMusicTagsRejected = errors.New("rejected by the app")

// SendMusicTags makes one attempt. Any error other than ErrMusicTagsRejected
// is worth trying again later.
func SendMusicTags(ctx context.Context, p MusicTags) error {
	return postToApp(ctx, "/api/internal/music-tags", p, ErrMusicTagsRejected)
}
