"""Tempo from the onset envelope's autocorrelation, numpy only. Good to a few
BPM on steady beats, which is all a style tag needs; rubato or beatless
tracks get None instead of a made up number."""

from __future__ import annotations

import numpy as np

SAMPLE_RATE = 48000
_N_FFT = 2048
_HOP = 512
_FPS = SAMPLE_RATE / _HOP
_MIN_BPM, _MAX_BPM = 60.0, 200.0
# A listener's sense of the beat sits around 120 BPM; halves and doubles of
# the true tempo get pushed toward it, the usual remedy for octave errors.
_PRIOR_CENTER, _PRIOR_WIDTH = 120.0, 1.0
_MIN_SECONDS = 8.0
_MIN_PEAK = 0.1


def onset_envelope(mono: np.ndarray) -> np.ndarray:
    if mono.size < _N_FFT:
        return np.zeros(0, dtype=np.float32)
    window = np.hanning(_N_FFT).astype(np.float32)
    frames = 1 + (mono.size - _N_FFT) // _HOP
    env = np.empty(frames, dtype=np.float32)
    prev = None
    for start in range(0, frames, 1024):
        count = min(1024, frames - start)
        idx = (np.arange(start, start + count) * _HOP)[:, None] + np.arange(_N_FFT)[None, :]
        mag = np.log1p(100.0 * np.abs(np.fft.rfft(mono[idx] * window, axis=1)))
        lead = mag[:1] if prev is None else prev
        diff = np.diff(np.concatenate([lead, mag], axis=0), axis=0)
        env[start:start + count] = np.maximum(diff, 0.0).mean(axis=1)
        prev = mag[-1:]
    return env


def estimate_bpm(mono: np.ndarray) -> int | None:
    if mono.size < _MIN_SECONDS * SAMPLE_RATE:
        return None
    env = onset_envelope(mono.astype(np.float32, copy=False))
    if env.size < 2:
        return None
    # Remove the slow loudness trend so the autocorrelation sees beats only.
    width = max(1, int(_FPS))
    trend = np.convolve(env, np.ones(width) / width, mode="same")
    env = np.maximum(env - trend, 0.0)
    env -= env.mean()
    energy = float(np.dot(env, env))
    if energy <= 1e-9:
        return None

    n = env.size
    spectrum = np.fft.rfft(env, 2 * n)
    acf = np.fft.irfft(spectrum * np.conj(spectrum))[:n] / energy

    lags = np.arange(n)
    lo = max(1, int(np.floor(60.0 * _FPS / _MAX_BPM)))
    hi = min(n - 2, int(np.ceil(60.0 * _FPS / _MIN_BPM)))
    if hi <= lo:
        return None
    bpm = 60.0 * _FPS / lags[lo:hi + 1]
    prior = np.exp(-0.5 * (np.log2(bpm / _PRIOR_CENTER) / _PRIOR_WIDTH) ** 2)
    score = acf[lo:hi + 1] * prior
    best = int(np.argmax(score))
    if acf[lo + best] < _MIN_PEAK:
        return None

    lag = float(lo + best)
    if 0 < best < score.size - 1:
        a, b, c = score[best - 1], score[best], score[best + 1]
        denom = a - 2 * b + c
        if denom != 0:
            lag += 0.5 * (a - c) / denom
    return int(round(60.0 * _FPS / lag))
