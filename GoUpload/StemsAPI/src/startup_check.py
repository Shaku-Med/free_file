"""Run when the image builds, as the user that serves the models: load them the
way main.py's startup does, in one process and in the same order, then push a
short tone through each. A broken install, weights it can't read or two models
that can't share a process then fail the build instead of the service."""

import os

import numpy as np

import describe
import separator


def tone(rate: int, channels: int, seconds: float = 5.0) -> np.ndarray:
    t = np.arange(int(seconds * rate)) / rate
    return np.tile(0.1 * np.sin(2 * np.pi * 220 * t), (channels, 1)).astype(np.float32)


def main() -> None:
    env = os.environ
    model = separator.load_model(env["STEMS_MODEL"], env["STEMS_MODEL_SHA256"])
    describer = describe.Describer(
        env["CLAP_MODEL_DIR"], env["CLAP_MODEL_SHA256"], env["AST_MODEL_DIR"], env["AST_MODEL_SHA256"], 1,
    )
    separator.separate_bands(model, tone(separator.SAMPLE_RATE, 2), 1)
    mono48k = tone(describe.SAMPLE_RATE, 1)[0]
    describer.describe(mono48k, tone(describe.audioset.SAMPLE_RATE, 1)[0])
    # A plain tone isn't music, so describe stops before CLAP; ask it directly.
    describer.genre_probabilities(mono48k)
    print("htdemucs, ast and clap ok in one process")


if __name__ == "__main__":
    main()
