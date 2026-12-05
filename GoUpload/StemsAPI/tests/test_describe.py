"""The describer's arithmetic, without the models: windowing, tempo, how
AudioSet scores read, and how CLAP's genre vote is allowed to narrow them.
The models themselves are loaded and checked when the image builds."""

import os
import re
import sys

import numpy as np
import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

import audioset  # noqa: E402
import describe  # noqa: E402
import music_labels as labels  # noqa: E402
import tempo  # noqa: E402

SR = describe.SAMPLE_RATE
NAME = re.compile(r"^[a-z0-9&' -]{1,40}$")
GENRE_NAMES = [g[0] for g in labels.GENRES]


def click_track(bpm: float, seconds: float) -> np.ndarray:
    out = np.zeros(int(seconds * SR), dtype=np.float32)
    n = int(0.12 * SR)
    hit = (np.sin(2 * np.pi * 60 * np.arange(n) / SR) * np.exp(-np.arange(n) / (0.03 * SR))).astype(np.float32)
    for t in np.arange(0, seconds, 60.0 / bpm):
        i = int(t * SR)
        out[i:i + n] += hit[: out.size - i]
    return out


def scores(**set_to) -> dict:
    p = {label: 0.0 for label in audioset.ALL_LABELS}
    p["Music"] = 0.9
    p.update({k.replace("_", " "): v for k, v in set_to.items()})
    return p


def clap_vote(**by_genre) -> np.ndarray:
    p = np.full(len(GENRE_NAMES), 1e-4)
    for name, value in by_genre.items():
        p[GENRE_NAMES.index(name.replace("_", " "))] = value
    return p / p.sum()


def test_labels_follow_the_app_rules():
    names = GENRE_NAMES + list(labels.FAMILIES) + list(audioset.INSTRUMENT_LABELS.values())
    names += list(audioset.MOOD_LABELS.values())
    assert all(NAME.match(n) for n in names)
    assert {"amapiano", "afrobeats", "drill", "trap", "reggaeton", "k-pop"} <= set(GENRE_NAMES)


def test_families_match_between_the_two_models():
    assert set(audioset.FAMILY_LABELS) == set(labels.FAMILIES)


def test_bad_label_table_is_refused(monkeypatch):
    monkeypatch.setattr(labels, "GENRES", labels.GENRES + (("amapiano", "african", ("again",)),))
    with pytest.raises(ValueError):
        labels.check()


@pytest.mark.parametrize("bpm", [92, 112, 128, 140, 174])
def test_tempo_of_a_steady_beat(bpm):
    found = tempo.estimate_bpm(click_track(bpm, 30))
    assert found is not None
    assert min(abs(found - bpm), abs(found - 2 * bpm), abs(2 * found - bpm)) <= 2


def test_no_tempo_for_silence_or_short_audio():
    assert tempo.estimate_bpm(np.zeros(SR * 20, dtype=np.float32)) is None
    assert tempo.estimate_bpm(click_track(120, 3)) is None


def test_windows_have_the_length_each_model_hears():
    for seconds in (4, 10, 31, 95, 600):
        clips = describe.windows(np.ones(int(seconds * SR), dtype=np.float32))
        assert 1 <= len(clips) <= describe.MAX_WINDOWS
        if seconds > 10:
            assert clips.shape[1] == describe.WINDOW
        ast = audioset.windows(np.ones(int(seconds * audioset.SAMPLE_RATE), dtype=np.float32))
        assert 1 <= len(ast) <= audioset.MAX_WINDOWS
        if seconds > 11:
            assert all(c.size == audioset.WINDOW for c in ast)


def test_talking_is_not_described():
    heard = audioset.read(scores(Music=0.02, Speech=0.85))
    assert heard["is_music"] is False


def test_music_with_no_nameable_style_is_not_described():
    heard = audioset.read(scores(Music=0.6, Speech=0.6, Background_music=0.003))
    assert heard["families"] == []
    assert heard["is_music"] is False


def test_melodic_rap_reads_as_both():
    heard = audioset.read(scores(
        Rhythm_and_blues=0.2, Hip_hop_music=0.1, Rapping=0.046, Singing=0.099,
        Male_singing=0.016, Female_singing=0.027, Reggae=0.04,
    ))
    assert heard["is_music"]
    assert [f["name"] for f in heard["families"]][:2] == ["r&b and soul", "hip hop"]
    assert heard["vocals"] == "rap and singing"
    assert heard["instruments"] == [] and heard["moods"] == []


@pytest.mark.parametrize("voice,want", [
    (dict(Rapping=0.3, Singing=0.1), "rap vocals"),
    (dict(Singing=0.3, Male_singing=0.2, Female_singing=0.02), "male vocals"),
    (dict(Singing=0.3, Male_singing=0.03, Female_singing=0.04), "vocals"),
    (dict(Singing=0.2, Choir=0.3), "choir"),
    (dict(Speech=0.5), "spoken word"),
    (dict(), "instrumental"),
])
def test_voice(voice, want):
    assert audioset.read(scores(Pop_music=0.5, **voice))["vocals"] == want


def test_instruments_and_a_clear_mood():
    heard = audioset.read(scores(
        Jazz=0.6, Saxophone=0.4, Piano=0.3, Drum_kit=0.2, Double_bass=0.1, Organ=0.06,
        Tender_music=0.1, Sad_music=0.02,
    ))
    assert heard["instruments"] == ["saxophone", "piano", "drums"]
    assert [m["name"] for m in heard["moods"]] == ["tender"]
    close = audioset.read(scores(Jazz=0.6, Tender_music=0.03, Sad_music=0.025))
    assert close["moods"] == []


def amapiano_heard():
    return audioset.read(scores(Music_of_Africa=0.5, Afrobeat=0.2, House_music=0.05, Singing=0.1, Male_singing=0.08))


def test_clap_names_the_subgenre_when_it_agrees():
    out = describe.summarize(amapiano_heard(), clap_vote(amapiano=0.6, afrobeats=0.1, deep_house=0.2), 112, 200.0)
    assert out["genres"][0]["name"] == "amapiano"
    assert out["tags"].startswith("amapiano, african, male vocals")
    assert out["tags"].endswith("112 bpm")
    assert out["description"] == "Amapiano, male vocals, around 112 BPM."


def test_clap_is_ignored_when_it_disagrees_about_the_family():
    out = describe.summarize(amapiano_heard(), clap_vote(amapiano=0.1, zouk=0.5, reggae=0.4), None, 200.0)
    assert out["genres"] == []
    assert out["tags"].split(", ")[0] == "african"
    assert "bpm" not in out["tags"]


def test_clap_pick_that_repeats_the_family_adds_nothing():
    heard = audioset.read(scores(Hip_hop_music=0.6, Rapping=0.4))
    out = describe.summarize(heard, clap_vote(hip_hop=0.7, trap=0.2), 140, 180.0)
    assert out["genres"] == []
    assert out["tags"] == "hip hop, rap vocals, 140 bpm"


def test_second_family_only_when_close():
    heard = audioset.read(scores(Rhythm_and_blues=0.2, Hip_hop_music=0.1, Rapping=0.05, Singing=0.1))
    out = describe.summarize(heard, None, 95, 193.0)
    assert out["tags"].startswith("r&b, hip hop, ")
    assert out["description"].startswith("R&B and hip hop, ")
    lone = describe.summarize(audioset.read(scores(Rock_music=0.6, Pop_music=0.05)), None, None, 60.0)
    assert lone["tags"].split(", ")[0] == "rock" and "pop" not in lone["tags"]
