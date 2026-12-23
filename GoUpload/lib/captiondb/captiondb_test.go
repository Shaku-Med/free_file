package captiondb

import (
	"context"
	"math"
	"path/filepath"
	"testing"
)

func TestSearch(t *testing.T) {
	db, err := Open(filepath.Join(t.TempDir(), "captions.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := context.Background()
	save := func(id string, passages ...Passage) {
		t.Helper()
		if err := db.Save(ctx, id, "source", passages); err != nil {
			t.Fatal(err)
		}
	}
	save("cooking", Passage{1, "Hello and welcome.", []float32{0, 1, 0}}, Passage{60, "Preheat the oven to 200.", []float32{1, 0.1, 0}})
	save("song", Passage{5, "Canción de amor, bébé", []float32{0, 0, 1}})
	save("quiet")

	ids := func(words []string, vector []float32, found []string, limit int) string {
		t.Helper()
		hits, err := db.Search(ctx, words, vector, found, limit)
		if err != nil {
			t.Fatal(err)
		}
		out := ""
		for _, h := range hits {
			out += h.UniqueID + " " + h.Text + ";"
		}
		return out
	}
	const oven = "cooking Preheat the oven to 200.;"
	for name, c := range map[string]struct {
		words  []string
		vector []float32
		found  []string
		limit  int
		want   string
	}{
		"by meaning":             {nil, []float32{1, 0, 0}, nil, 5, oven},
		"unlike anything":        {nil, []float32{-1, -1, -1}, nil, 5, ""},
		"only words":             {[]string{"oven"}, nil, nil, 5, ""},
		"no room for others":     {nil, []float32{1, 0, 0}, nil, 0, ""},
		"found needs no room":    {nil, []float32{1, 0, 0}, []string{"cooking"}, 0, oven},
		"loose match when found": {nil, []float32{0.45, 0, -0.9}, []string{"cooking"}, 0, oven},
		"loose match otherwise":  {nil, []float32{0.45, 0, -0.9}, nil, 5, ""},
		"accents and case":       {[]string{"CANCION"}, []float32{0, 0.95, 0.3}, []string{"song"}, 0, "song Canción de amor, bébé;"},
		"operators are words":    {[]string{`" OR body:*`, "NEAR(", "'); DROP TABLE videos;--"}, []float32{1, 0, 0}, nil, 5, oven},
		"wrong size vector":      {nil, []float32{1}, nil, 5, ""},
	} {
		if got := ids(c.words, c.vector, c.found, c.limit); got != c.want {
			t.Errorf("%s: got %q want %q", name, got, c.want)
		}
	}

	save("cooking", Passage{2, "Now about cars.", []float32{0, 1, 0}})
	if got := ids(nil, []float32{1, 0, 0}, nil, 5); got != "" {
		t.Errorf("old captions still found: %q", got)
	}
	if err := db.Forget(ctx, "cooking"); err != nil {
		t.Fatal(err)
	}
	if have, err := db.Sources(ctx); err != nil || len(have) != 2 || have["quiet"] != "source" {
		t.Fatalf("holds %v, err %v", have, err)
	}
}

func TestSqueezeKeepsLikeness(t *testing.T) {
	a, b := make([]float32, 384), make([]float32, 384)
	for i := range a {
		a[i], b[i] = float32(math.Sin(float64(i))), float32(math.Sin(float64(i)*1.1))
	}
	exact := 0.0
	na, nb := 0.0, 0.0
	for i := range a {
		exact += float64(a[i]) * float64(b[i])
		na += float64(a[i]) * float64(a[i])
		nb += float64(b[i]) * float64(b[i])
	}
	if got := likeness(a, squeeze(b)); math.Abs(got-exact/math.Sqrt(na*nb)) > 0.01 {
		t.Fatalf("got %f want %f", got, exact/math.Sqrt(na*nb))
	}
}
