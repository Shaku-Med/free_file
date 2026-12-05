"""Describes a track the way a style prompt reads, as in
"r&b, hip hop, rap vocals, synth, energetic, 95 bpm".

AST (audioset.py) is the ear: music or not, genre family, voice, instruments,
mood. LAION CLAP (larger_clap_general) only narrows a family AST picked down
to a subgenre such as amapiano or drill, and only when the two agree, since
on its own it labels talking as rap. CLAP scores a genre by how close the
audio sits to the sentences describing it (music_labels.py); only its audio
half is kept once those are embedded at start.

Not larger_clap_music: the weights published under that name are an untrained
initialization (every bias zero, every LayerNorm weight one).
"""

from __future__ import annotations

import gc
import logging
import os

import numpy as np

import audioset
import music_labels as labels
import tempo
from separator import sha256_file

log = logging.getLogger("stemsapi")

SAMPLE_RATE = 48000
# CLAP hears exactly 10 s. Anything longer is cut at a random spot by its
# feature extractor, so windows are cut here to that length on purpose.
WINDOW = 10 * SAMPLE_RATE
MAX_WINDOWS = 5
MAX_SECONDS = 600
TEMPO_SECONDS = 60
MIN_SECONDS = 3
WEIGHTS_FILE = "pytorch_model.bin"

# Near the checkpoint's own learned softmax scale (38.7).
GENRE_SCALE = 40.0
# A subgenre is named when it holds this much of CLAP's vote inside a family
# AST picked, and CLAP gives that family at least FAMILY_AGREEMENT overall.
SUBGENRE_SHARE = 0.5
FAMILY_AGREEMENT = 0.3
MIN_FAMILY_FOR_SUBGENRE = 0.25
MAX_SUBGENRES = 2
# A second family joins the style line when it is at least this close to the first.
SECOND_FAMILY_RATIO = 0.5

# Shorter words for a family in the style line.
FAMILY_TAGS = {
    "r&b and soul": "r&b",
    "country and folk": "country",
    "gospel and worship": "gospel",
    "middle eastern": "middle eastern",
}

_VOICE_WORDS = {
    "rap vocals": "rapped vocals",
    "rap and singing": "rapped and sung vocals",
    "vocals": "vocals",
    "male vocals": "male vocals",
    "female vocals": "female vocals",
    "choir": "a choir",
    "spoken word": "spoken word",
    "instrumental": "no vocals",
}


def _pooled(out):
    """get_*_features returns a tensor in older transformers and an output
    object holding it in pooler_output from v5 on."""
    return getattr(out, "pooler_output", out)


def _unit(x: np.ndarray) -> np.ndarray:
    norm = np.linalg.norm(x, axis=-1, keepdims=True)
    return x / np.maximum(norm, 1e-9)


def _softmax(sims: np.ndarray, scale: float) -> np.ndarray:
    """Per window softmax, averaged over windows: [w, k] -> [k]."""
    z = sims * scale
    z = z - z.max(axis=1, keepdims=True)
    e = np.exp(z)
    return (e / e.sum(axis=1, keepdims=True)).mean(axis=0)


def windows(mono: np.ndarray) -> np.ndarray:
    """Up to MAX_WINDOWS clips of exactly WINDOW samples spread over the middle
    80% of the track, where intros and fade outs don't speak for it."""
    n = mono.size
    if n <= WINDOW:
        return mono[None, :].copy()
    count = int(min(MAX_WINDOWS, max(1, n // (3 * WINDOW))))
    hi = min(max(int(0.1 * n), int(0.9 * n) - WINDOW), n - WINDOW)
    lo = min(int(0.1 * n), hi)
    starts = np.linspace(lo, hi, count).astype(int)
    return np.stack([mono[s:s + WINDOW] for s in starts])


def tempo_slice(mono: np.ndarray) -> np.ndarray:
    span = TEMPO_SECONDS * SAMPLE_RATE
    if mono.size <= span:
        return mono
    start = (mono.size - span) // 2
    return mono[start:start + span]


class Describer:
    def __init__(self, clap_dir: str, clap_sha256: str, ast_dir: str, ast_sha256: str, threads: int):
        import torch
        from transformers import ClapModel, ClapProcessor

        actual = sha256_file(os.path.join(clap_dir, WEIGHTS_FILE))
        if actual != clap_sha256.lower():
            raise SystemExit(f"CLAP weights hash mismatch: got {actual}")

        self._torch = torch
        self._threads = max(1, threads)
        torch.set_num_threads(self._threads)
        self.tagger = audioset.Tagger(ast_dir, ast_sha256, threads)
        self.processor = ClapProcessor.from_pretrained(clap_dir, local_files_only=True)
        model = ClapModel.from_pretrained(clap_dir, local_files_only=True).eval()

        rows = []
        with torch.inference_mode():
            for _, _, sentences in labels.GENRES:
                tok = self.processor.tokenizer(list(sentences), padding=True, return_tensors="pt")
                emb = _pooled(model.get_text_features(**tok)).float().numpy()
                rows.append(_unit(_unit(emb).mean(axis=0)))
        self.genres = np.stack(rows).astype(np.float32)

        # The text half is about two thirds of the weights and is never used again.
        del model.text_model
        del model.text_projection
        gc.collect()
        self.model = model

    def genre_probabilities(self, mono48k: np.ndarray) -> np.ndarray:
        torch = self._torch
        torch.set_num_threads(self._threads)
        per_window = []
        with torch.inference_mode():
            for clip in windows(mono48k):
                feats = self.processor.feature_extractor([clip], sampling_rate=SAMPLE_RATE, return_tensors="pt")
                per_window.append(_pooled(self.model.get_audio_features(**feats)).float().numpy()[0])
        audio = _unit(np.stack(per_window))
        return _softmax(audio @ self.genres.T, GENRE_SCALE)

    def describe(self, mono48k: np.ndarray, mono16k: np.ndarray) -> dict:
        if mono48k.size < MIN_SECONDS * SAMPLE_RATE:
            raise ValueError("audio too short")
        seconds = mono48k.size / SAMPLE_RATE
        heard = audioset.read(self.tagger.probabilities(mono16k))
        if not heard["is_music"]:
            return {"version": 2, "is_music": False, "music": heard["music"], "seconds": round(seconds, 1)}
        genre_p = self.genre_probabilities(mono48k) if heard["families"] else None
        return summarize(heard, genre_p, tempo.estimate_bpm(tempo_slice(mono48k)), seconds)


def subgenres(families: list[dict], genre_p: np.ndarray | None) -> list[dict]:
    """CLAP's pick inside each family AST heard, when it is clear and CLAP
    agrees about the family. A pick that just repeats the family ("hip hop"
    inside hip hop) says nothing new and is left out."""
    if genre_p is None:
        return []
    family_of = np.array([labels.GENRES[i][1] for i in range(len(labels.GENRES))])
    out = []
    for fam in families:
        if fam["score"] < MIN_FAMILY_FOR_SUBGENRE:
            continue
        members = np.flatnonzero(family_of == fam["name"])
        mass = float(genre_p[members].sum()) if members.size else 0.0
        if mass < FAMILY_AGREEMENT:
            continue
        best = int(members[np.argmax(genre_p[members])])
        share = float(genre_p[best]) / mass
        name = labels.GENRES[best][0]
        if share < SUBGENRE_SHARE or name == fam["name"] or name == FAMILY_TAGS.get(fam["name"]):
            continue
        out.append({"name": name, "family": fam["name"], "score": round(fam["score"] * share, 3)})
        if len(out) == MAX_SUBGENRES:
            break
    return out


def summarize(heard: dict, genre_p: np.ndarray | None, bpm: int | None, seconds: float) -> dict:
    """What AST heard plus CLAP's genre vote in, the answer GoUpload stores out.
    Pure, so tests can drive it."""
    families = heard["families"]
    genres = subgenres(families, genre_p)

    style = [g["name"] for g in genres]
    spoken = list(style)
    covered = {g["family"] for g in genres}
    for i, fam in enumerate(families[:2]):
        if i == 1 and fam["score"] < SECOND_FAMILY_RATIO * families[0]["score"]:
            break
        word = FAMILY_TAGS.get(fam["name"], fam["name"])
        if word not in style:
            style.append(word)
        if fam["name"] not in covered and word not in spoken:
            spoken.append(word)

    moods = [m["name"] for m in heard["moods"]]
    tags = [*style, heard["vocals"], *heard["instruments"], *moods]
    if bpm:
        tags.append(f"{bpm} bpm")

    return {
        "version": 2,
        "is_music": True,
        "music": heard["music"],
        "families": families,
        "genres": genres,
        "moods": heard["moods"],
        "instruments": heard["instruments"],
        "vocals": heard["vocals"],
        "bpm": bpm,
        "seconds": round(seconds, 1),
        "tags": ", ".join(tags),
        "description": sentence(spoken, moods, heard["instruments"], heard["vocals"], bpm),
    }


def _join(words: list[str]) -> str:
    if len(words) <= 1:
        return "".join(words)
    return ", ".join(words[:-1]) + " and " + words[-1]


def sentence(style: list[str], moods: list[str], instruments: list[str], vocals: str, bpm: int | None) -> str:
    what = " and ".join(style[:3]) if style else "music"
    text = " ".join(w for w in (_join(moods), what) if w)
    if instruments:
        text += f" with {_join(instruments)}"
    parts = [text, _VOICE_WORDS.get(vocals, vocals)]
    if bpm:
        parts.append(f"around {bpm} BPM")
    out = ", ".join(parts) + "."
    out = out[0].upper() + out[1:]
    return out.replace("R&b", "R&B").replace("r&b", "R&B")
