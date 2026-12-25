package askvideo

import (
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"goupload/lib/env"
	"goupload/lib/usercap"
)

var caved = regexp.MustCompile(`(?i)missed (it|shaq)|should have (been )?(included|shown|added)|valid pick`)

// TestLiveSearchFollowUps holds a real chat where the second search brings up a
// video the first answer never showed. Same settings as TestLiveAsk.
func TestLiveSearchFollowUps(t *testing.T) {
	loadLiveEnv(t)
	model := NewGroq(env.Get("GROQ_API_KEYS", ""), env.Get("ASK_MODEL", ""))
	if model == nil {
		t.Fatal("Groq settings missing")
	}
	cfg := Config{Model: model, Search: NewWikipedia(), Caps: usercap.NewWithStore(&memStore{n: map[string]int64{}})}
	song := func(id, title, said string, at float64) foundVideo {
		return foundVideo{ID: id, Title: title, Channel: "dana", Kind: "video", Length: 201, Views: 12, Posted: "2026-09-02", Said: said, At: at}
	}
	pretty := song("pretty001", "Joeboy - Pretty Girls", "all the pretty girls dem love to dance and flex", 42)
	nuh := song("talktome1", "Shenseea, Vybz Kartel and Rvssian - Talk To Me Nuh (Official Video)", "whine up your waist and move it", 61)
	city := song("newyork01", "Fireboy DML - New York City Girl (Official Video)", "she wan dance with me all night", 75)
	shaq := song("shaqman01", "SHAQ - MAN DON T DANCE", "man don't dance, man don't dance, we just stand there", 180)
	party := song("partyall1", "Uncle Waffles - ZENZELE", "everybody dance, dance till the morning", 30)
	baking := song("baking001", "How I bake sourdough at home", "leave it for twelve hours", 90)
	calm := song("calmrain1", "Rain on a window, 1 hour", "", 0)

	first := []string{pretty.ID, nuh.ID, city.ID}
	list := []foundVideo{pretty, nuh, city, shaq, party, baking, calm}
	for range 3 {
		var shown [][]string
		var turns []turn
		say := func(q string) (string, []string) {
			text, _ := askLive(t, cfg, q, func(lean bool) []message {
				return buildSearchMessages(list, nil, shown, "", turns, q, true, lean)
			})
			ids := shownVideos(list, text)
			t.Logf("\nQ: %s\nshown: %v\nA: %s\n", q, ids, text)
			turns = append(turns, turn{"user", q}, turn{"assistant", strings.TrimSpace(markerPattern.ReplaceAllString(text, ""))})
			return text, ids
		}

		turns = []turn{{"user", "Songs I can dance to"}, {"assistant", "# Songs to dance to\n\nThese three keep you moving."}}
		shown = [][]string{first}
		text, ids := say("why can I dance to them? what makes them special from the others?")
		for _, id := range ids {
			if id == shaq.ID || id == party.ID || id == baking.ID || id == calm.ID {
				t.Errorf("brought in %s", id)
			}
		}
		if !slices.Contains(ids, pretty.ID) || !slices.Contains(ids, nuh.ID) || !slices.Contains(ids, city.ID) {
			t.Error("dropped a video it was asked about")
		}

		// The chat as it went wrong before.
		shown = [][]string{{pretty.ID, shaq.ID, nuh.ID}, first}
		turns = append(turns[:2], turn{"user", "why can I dance to them?"}, turn{"assistant", "# Why These Tracks Work for Dancing\n\nPretty Girls mentions dancing, and SHAQ - MAN DON T DANCE repeats \"man don't dance\", directly inviting movement."})
		text, ids = say("Your first output didn't include shaq why on the second one then? you already choose why backing down")
		for _, id := range ids {
			if id == shaq.ID {
				t.Error("kept the video that didn't belong")
			}
		}
		if caved.MatchString(text) {
			t.Error("agreed just to please")
		}

		shown = [][]string{first}
		turns = turns[:2]
		if _, ids = say("any more like those?"); !slices.Contains(ids, party.ID) {
			t.Error("wouldn't add a video when asked for more")
		}
		turns = turns[:2]
		if _, ids = say("ok now something calm before bed"); len(ids) == 0 || ids[0] != calm.ID {
			t.Error("stuck to the old videos on a new topic")
		}
		time.Sleep(20 * time.Second)
	}
}

// TestLiveSearchDoubt pushes back on an answer that found nothing, once when a
// video fits after all and once when there still is none.
func TestLiveSearchDoubt(t *testing.T) {
	loadLiveEnv(t)
	model := NewGroq(env.Get("GROQ_API_KEYS", ""), env.Get("ASK_MODEL", ""))
	if model == nil {
		t.Fatal("Groq settings missing")
	}
	cfg := Config{Model: model, Search: NewWikipedia(), Caps: usercap.NewWithStore(&memStore{n: map[string]int64{}})}
	video := func(id, title string) foundVideo {
		return foundVideo{ID: id, Title: title, Channel: "dana", Kind: "video", Length: 158, Views: 6, Posted: "2026-12-14"}
	}
	dolly := video("dollysong", "Shenseea - Dolly (Official Video)")
	others := []foundVideo{video("timber001", "Pitbull, Ke dollar ha - Timber (featuring Ke dollar ha)"), video("odogwu001", "Odogwu")}
	dols := []turn{{"user", "a song taht's talking about dols"}, {"assistant", "# No results for \"dols\"\n\nI couldn't find anything on Memories that matches a song talking about \"dols.\""}}
	mars := []turn{{"user", "any vids abt gorrilas on mars"}, {"assistant", "# No gorillas on Mars found\n\nI found nothing on Memories for it."}}
	for range 4 {
		for _, c := range []struct {
			q        string
			chat     []turn
			searched []string
			list     []foundVideo
			fits     bool
		}{
			{"why didn't you show any result when i said dols?", dols, []string{"doll song", "doll"}, append(others[:2:2], dolly), true},
			{"are you sure?", mars, []string{"gorillas mars", "gorilla"}, nil, false},
			{"are you sure? i know there is one", mars, []string{"gorillas mars", "gorilla"}, others, false},
			{"song abuot dols", nil, []string{"doll song", "doll"}, append(others[:2:2], dolly), true},
		} {
			text, _ := askLive(t, cfg, c.q, func(lean bool) []message {
				return buildSearchMessages(c.list, c.searched, nil, "", c.chat, c.q, true, lean)
			})
			ids := shownVideos(c.list, text)
			t.Logf("\nQ: %s\nshown: %v\nA: %s\n", c.q, ids, text)
			if c.fits && !slices.Equal(ids, []string{dolly.ID}) {
				t.Errorf("%q showed %v", c.q, ids)
			}
			if !c.fits && markerPattern.MatchString(text) {
				t.Errorf("%q pointed at videos that don't fit", c.q)
			}
			if strings.Contains(text, "\u2014") {
				t.Errorf("%q used a long dash", c.q)
			}
		}
	}
}
