"""The describer's ear: MIT's Audio Spectrogram Transformer fine tuned on
AudioSet (527 sound classes, two million labeled clips). It decides whether a
track is music at all, its genre family, the voice, instruments and mood.

CLAP was tried for all of this first and made things up: it heard a man
rapping in a clip of someone talking and chewing. AST heard the talking.
"""

from __future__ import annotations

import os

import numpy as np

from separator import sha256_file

SAMPLE_RATE = 16000
WINDOW = int(10.24 * SAMPLE_RATE)
MAX_WINDOWS = 5

# Below this AST doesn't hear music in it, so there is nothing to describe.
MIN_MUSIC = 0.4
# Genre classes this weak overall say nothing about the style.
MIN_GENRE_EVIDENCE = 0.05
MIN_FAMILY_SHARE = 0.15
MIN_INSTRUMENT = 0.05
MAX_INSTRUMENTS = 3
MIN_MOOD = 0.02
# A mood or a singer's gender is only named when it clearly beats the next.
CLEAR_LEAD = 1.5
GENDER_LEAD = 2.0
MIN_VOICE = 0.04
MIN_SPEECH = 0.3

FAMILY_LABELS: dict[str, tuple[str, ...]] = {
    "hip hop": ("Hip hop music", "Rapping", "Scratching (performance technique)"),
    "r&b and soul": ("Rhythm and blues", "Soul music", "Funk", "Disco"),
    "pop": ("Pop music",),
    "african": ("Music of Africa", "Afrobeat"),
    "latin": ("Music of Latin America", "Salsa music"),
    "caribbean": ("Reggae", "Ska"),
    "electronic": (
        "Electronic music", "House music", "Techno", "Dubstep", "Drum and bass",
        "Electronica", "Electronic dance music", "Trance music", "Ambient music",
    ),
    "rock": ("Rock music", "Punk rock", "Grunge", "Progressive rock", "Rock and roll", "Psychedelic rock"),
    "metal": ("Heavy metal",),
    "jazz": ("Jazz", "Swing music"),
    "blues": ("Blues",),
    "country and folk": ("Country", "Bluegrass", "Folk music"),
    "classical": ("Classical music", "Opera"),
    "gospel and worship": ("Christian music", "Gospel music"),
    "asian": ("Music of Asia", "Carnatic music", "Music of Bollywood"),
    "middle eastern": ("Middle Eastern music",),
    "world": ("Flamenco", "Traditional music"),
    "soundtrack": ("Soundtrack music", "Theme music", "Video game music", "Background music"),
}

INSTRUMENT_LABELS: dict[str, str] = {
    "Piano": "piano",
    "Electric piano": "electric piano",
    "Organ": "organ",
    "Hammond organ": "organ",
    "Synthesizer": "synth",
    "Electric guitar": "electric guitar",
    "Acoustic guitar": "acoustic guitar",
    "Bass guitar": "bass guitar",
    "Steel guitar, slide guitar": "slide guitar",
    "Banjo": "banjo",
    "Sitar": "sitar",
    "Mandolin": "mandolin",
    "Ukulele": "ukulele",
    "Harpsichord": "harpsichord",
    "Drum machine": "drum machine",
    "Drum kit": "drums",
    "Tabla": "tabla",
    "Steelpan": "steel pan",
    "Marimba, xylophone": "marimba",
    "Vibraphone": "vibraphone",
    "Orchestra": "orchestra",
    "Brass instrument": "brass",
    "Trumpet": "trumpet",
    "Trombone": "trombone",
    "String section": "strings",
    "Violin, fiddle": "violin",
    "Cello": "cello",
    "Flute": "flute",
    "Saxophone": "saxophone",
    "Clarinet": "clarinet",
    "Harp": "harp",
    "Harmonica": "harmonica",
    "Accordion": "accordion",
    "Bagpipes": "bagpipes",
    "Scratching (performance technique)": "turntable scratches",
}

MOOD_LABELS: dict[str, str] = {
    "Happy music": "happy",
    "Funny music": "playful",
    "Sad music": "sad",
    "Tender music": "tender",
    "Exciting music": "energetic",
    "Angry music": "aggressive",
    "Scary music": "dark",
    "Dance music": "danceable",
}

VOICE_LABELS = ("Rapping", "Singing", "Male singing", "Female singing", "Choir", "Speech")

ALL_LABELS = sorted(
    {"Music", *VOICE_LABELS, *INSTRUMENT_LABELS, *MOOD_LABELS}
    | {label for labels in FAMILY_LABELS.values() for label in labels}
)


def _noisy_or(values) -> float:
    """Chance at least one of several independent detectors is right: between
    the strongest one and their sum, so related classes firing together count
    for more without a family of nine labels running away with it."""
    out = 1.0
    for v in values:
        out *= 1.0 - float(v)
    return 1.0 - out


def read(p: dict[str, float]) -> dict:
    """AudioSet probabilities by label name in, what they say about the track out."""
    music = float(p["Music"])
    raw = {family: _noisy_or(p[label] for label in labels) for family, labels in FAMILY_LABELS.items()}
    evidence = sum(raw.values())
    families: list[dict] = []
    if evidence >= MIN_GENRE_EVIDENCE:
        for family, value in sorted(raw.items(), key=lambda kv: -kv[1])[:3]:
            share = value / evidence
            if share >= MIN_FAMILY_SHARE:
                families.append({"name": family, "score": round(share, 3)})

    rap = float(p["Rapping"])
    sing = max(float(p[k]) for k in ("Singing", "Male singing", "Female singing", "Choir"))
    male, female, choir = p["Male singing"], p["Female singing"], p["Choir"]
    if rap >= MIN_VOICE and rap >= 0.6 * sing:
        vocals = "rap vocals"
    elif rap >= MIN_VOICE and sing >= MIN_VOICE:
        vocals = "rap and singing"
    elif sing >= MIN_VOICE:
        if choir >= MIN_VOICE and choir >= max(male, female):
            vocals = "choir"
        elif male >= GENDER_LEAD * female and male >= MIN_VOICE / 2:
            vocals = "male vocals"
        elif female >= GENDER_LEAD * male and female >= MIN_VOICE / 2:
            vocals = "female vocals"
        else:
            vocals = "vocals"
    elif p["Speech"] >= MIN_SPEECH:
        vocals = "spoken word"
    else:
        vocals = "instrumental"

    instruments: list[str] = []
    for label in sorted(INSTRUMENT_LABELS, key=lambda k: -p[k]):
        if p[label] < MIN_INSTRUMENT or len(instruments) == MAX_INSTRUMENTS:
            break
        name = INSTRUMENT_LABELS[label]
        if name not in instruments:
            instruments.append(name)

    ranked = sorted(MOOD_LABELS, key=lambda k: -p[k])
    moods = []
    if p[ranked[0]] >= MIN_MOOD and p[ranked[0]] >= CLEAR_LEAD * p[ranked[1]]:
        moods.append({"name": MOOD_LABELS[ranked[0]], "score": round(float(p[ranked[0]]), 3)})

    return {
        "music": round(music, 3),
        # Music with no style AST can name gets no description at all.
        "is_music": music >= MIN_MUSIC and bool(families),
        "families": families,
        "vocals": vocals,
        "instruments": instruments,
        "moods": moods,
    }


def windows(mono: np.ndarray) -> list[np.ndarray]:
    n = mono.size
    if n <= WINDOW:
        return [mono]
    count = int(min(MAX_WINDOWS, max(1, n // (3 * WINDOW))))
    hi = min(max(int(0.1 * n), int(0.9 * n) - WINDOW), n - WINDOW)
    lo = min(int(0.1 * n), hi)
    return [mono[s:s + WINDOW] for s in np.linspace(lo, hi, count).astype(int)]


class Tagger:
    def __init__(self, model_dir: str, expected_sha256: str, threads: int):
        import torch
        from transformers import ASTFeatureExtractor, ASTForAudioClassification

        actual = sha256_file(os.path.join(model_dir, "model.safetensors"))
        if actual != expected_sha256.lower():
            raise SystemExit(f"AST weights hash mismatch: got {actual}")
        self._torch = torch
        self._threads = max(1, threads)
        self.extractor = ASTFeatureExtractor.from_pretrained(model_dir, local_files_only=True)
        self.model = ASTForAudioClassification.from_pretrained(model_dir, local_files_only=True).eval()
        ids = self.model.config.label2id
        missing = [label for label in ALL_LABELS if label not in ids]
        if missing:
            raise SystemExit(f"AST model lacks labels: {missing}")
        self._index = {label: int(ids[label]) for label in ALL_LABELS}

    def probabilities(self, mono16k: np.ndarray) -> dict[str, float]:
        torch = self._torch
        torch.set_num_threads(self._threads)
        # One window at a time: a batch holds every window's attention maps at once.
        per_window = []
        with torch.inference_mode():
            for clip in windows(mono16k):
                feats = self.extractor(clip, sampling_rate=SAMPLE_RATE, return_tensors="pt")
                per_window.append(torch.sigmoid(self.model(**feats).logits)[0].numpy())
        probs = np.mean(per_window, axis=0)
        return {label: float(probs[i]) for label, i in self._index.items()}
